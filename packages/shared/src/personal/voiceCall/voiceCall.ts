/**
 * A voice call's client side, shared by the web app and the phone: state, call-bar words, and the
 * controller over the fork's routes (apps/server/src/personal/voice/). Each client supplies a
 * `CallPlatform`: route request, microphone, audio link. No credential reaches a client.
 */
import type { TurnCueEvent, TurnCueKind } from "./turnCues.ts";
import { type TurnTap, VOICE_TURN_TAP_ROUTE } from "./turnLabels.ts";

/** Which voice layer a call uses, in the order both clients offer them. */
export const VOICE_CALL_ENGINES = ["codex", "local", "openai"] as const;
export type VoiceCallEngine = (typeof VOICE_CALL_ENGINES)[number];

/** How the mic behaves on a call: always open, or muted until William holds to talk. */
export const VOICE_MIC_MODES = ["open", "push-to-talk"] as const;
export type VoiceMicMode = (typeof VOICE_MIC_MODES)[number];
export const DEFAULT_MIC_MODE: VoiceMicMode = "open";

export const VOICE_CALL_ROUTE = "/api/personal/voice/call";
export const VOICE_HANGUP_ROUTE = "/api/personal/voice/hangup";
/** Moves a live call to another thread without reconnecting the voice engine. */
export const VOICE_SWITCH_ROUTE = "/api/personal/voice/switch";
export const VOICE_LOCAL_ROUTE = "/api/personal/voice/local";
/** Changes a live call's pause before sending; the next turn waits that long. */
export const VOICE_PAUSE_ROUTE = "/api/personal/voice/pause";
/** "Label my turns" on or off for a live call: his turn then ends only when he taps. */
export const VOICE_LABEL_TURNS_ROUTE = "/api/personal/voice/label-turns";
/** William tapped to end his turn now; kept as a ground-truth end of turn. */
export const VOICE_END_TURN_ROUTE = "/api/personal/voice/end-turn";
/** William skipped the reply being read: drops its remaining speech without barge-in. */
export const VOICE_SKIP_ROUTE = "/api/personal/voice/skip";
/** A new offer for a live call whose voice connection dropped; the call carries on. */
export const VOICE_RECONNECT_ROUTE = "/api/personal/voice/reconnect";
/** The mic's word on whether William is speaking, for Codex and OpenAI calls. */
export const VOICE_MIC_ROUTE = "/api/personal/voice/mic";
/**
 * The call's audio link is up. A Codex or OpenAI call's first words (an answered ring's opening)
 * wait for it: words the voice gets before the link is up go unsaid.
 */
export const VOICE_READY_ROUTE = "/api/personal/voice/ready";
/** How long a client waits for its audio link before reporting it up anyway. */
export const LINK_UP_WAIT_MS = 10_000;
/** The phone's VoIP push token, so agents can ring it (README: phoneIncomingCalls). */
export const PHONE_DEVICE_ROUTE = "/api/personal/phone/device";
/** What became of a ring on the phone: answered, declined or missed. */
export const PHONE_RING_ROUTE = "/api/personal/phone/ring";

export { createSpeechActivity, MIC_QUIET_HANG_MS } from "./utteranceDetector.ts";
export { createEchoGate, ECHO_BANDS, ECHO_SAMPLE_RATE, type EchoProfile } from "./echoGate.ts";
export * from "./turnLabels.ts";
export {
  DYNAMIC_COMPLETE_MS,
  DYNAMIC_LONG_TURN_MS,
  DYNAMIC_PAUSE_MS,
  DYNAMIC_UNFINISHED_MS,
  DYNAMIC_UNSURE_MS,
  judgeTurnEnding,
  trailsOff,
  turnWaitMs,
  type TurnEnding,
} from "./turnEnd.ts";
export {
  CUE_ECHO_WINDOW_MS,
  isTurnCueText,
  RECEIVED_GRACE_MS,
  TURN_CUE_KINDS,
  TURN_CUES,
  WAITING_AFTER_MS,
  type TurnCueEvent,
  type TurnCueKind,
} from "./turnCues.ts";

/** What the local loop needs to play turn cues (`turnCues.ts`). */
export interface LocalTurnCueOptions {
  /** The setting, and not muted; read whenever a cue would play. */
  readonly enabled: () => boolean;
  /** Whether the agent is still working on a reply. */
  readonly replyPending: () => boolean;
  readonly onEvent?: (event: TurnCueEvent) => void;
}
/** How often a client reads the server's view of a live call. */
export const VOICE_CALL_REFRESH_MS = 1_500;
/** Speech heard or said within this long counts as "now" for the call bar. */
const SPEECH_FRESH_MS = 1_200;

/**
 * The pause before sending: how long William can be quiet mid-thought before the call sends what
 * he said. Every client offers the same range, in the same steps.
 */
export const PAUSE_MIN_MS = 500;
export const PAUSE_MAX_MS = 3_000;
export const PAUSE_STEP_MS = 250;
export const DEFAULT_PAUSE_MS = 1_500;
export const PAUSE_CHOICES_MS: ReadonlyArray<number> = Array.from(
  { length: (PAUSE_MAX_MS - PAUSE_MIN_MS) / PAUSE_STEP_MS + 1 },
  (_, index) => PAUSE_MIN_MS + index * PAUSE_STEP_MS,
);

/** A pause in range and on a step; anything unreadable is the default. */
export function clampPause(ms: unknown): number {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return DEFAULT_PAUSE_MS;
  const stepped = Math.round(ms / PAUSE_STEP_MS) * PAUSE_STEP_MS;
  return Math.min(PAUSE_MAX_MS, Math.max(PAUSE_MIN_MS, stepped));
}

/** One step longer (+1) or shorter (-1), held at the ends. */
export function stepPause(ms: number, direction: 1 | -1): number {
  return clampPause(clampPause(ms) + direction * PAUSE_STEP_MS);
}

/** A pause as William reads it: "1.5 s", "0.75 s". */
export function formatPause(ms: number): string {
  return `${clampPause(ms) / 1000} s`;
}

/** A thread on one environment; structurally the contracts' `ScopedThreadRef`. */
export interface CallThreadRef<EnvironmentId extends string = string> {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
}

export interface CallLine {
  readonly at: number;
  readonly speaker: "you" | "voice" | "call";
  readonly text: string;
}

/** Why a call didn't start; the bar words it. A server refusal carries its own sentence. */
export type CallError =
  | { readonly kind: "microphone" }
  | { readonly kind: "start" }
  | { readonly kind: "server"; readonly message: string };

export interface VoiceCallState<Ref extends CallThreadRef = CallThreadRef> {
  readonly phase: "idle" | "connecting" | "live" | "ended";
  readonly threadRef: Ref | null;
  /** The engine the call runs on, from the moment it starts. */
  readonly callEngine: VoiceCallEngine | null;
  readonly callId: string | null;
  readonly startedAt: number | null;
  readonly muted: boolean;
  /** When the voice last spoke and when William was last heard. */
  readonly voiceAt: number;
  readonly heardAt: number;
  /** The server's view: the agent at work, a request waiting on William, the transcript. */
  readonly working: boolean;
  readonly pending: "approval" | "question" | null;
  /** Other agents' updates the call holds while William talks. */
  readonly held: number;
  readonly transcript: ReadonlyArray<CallLine>;
  readonly endReason: string | null;
  readonly error: CallError | null;
  /**
   * The voice connection under a live call: up, being reconnected, or dropped and waiting on
   * William (Reconnect, or Switch to local voice). The server holds his words meanwhile.
   */
  readonly link: "up" | "reconnecting" | "dropped";
  /** Why the voice can't speak on this call (no local voice installed); the bar says so. */
  readonly voiceProblem: string | null;
  /** Why the server refused to end the call after an optimistic hang-up rolled back. */
  readonly hangupError: string | null;
  /**
   * "Label my turns", a training mode for the voice turn lab: William's turn ends only when he
   * taps End my turn (Space on the desktop), and each tap is kept as a ground-truth end of turn.
   */
  readonly labelTurns: boolean;
  /** "Keep call here": opt out of automatically following sidebar thread switches. */
  readonly followLocked: boolean;
  /** Call pills pinned under a chat header (web only); the host floats one only where none is. */
  readonly inlineBars: number;
}

export const idleVoiceCall: VoiceCallState<never> = {
  phase: "idle",
  threadRef: null,
  callEngine: null,
  callId: null,
  startedAt: null,
  muted: false,
  voiceAt: 0,
  heardAt: 0,
  working: false,
  pending: null,
  held: 0,
  transcript: [],
  endReason: null,
  error: null,
  link: "up",
  voiceProblem: null,
  hangupError: null,
  labelTurns: false,
  followLocked: false,
  inlineBars: 0,
};

/** What the call bar says, in William's terms: who has the floor right now. */
export type CallStatus =
  | "connecting"
  | "speaking"
  | "listening"
  | "your-turn"
  | "working"
  | "muted";

export function callStatus(state: VoiceCallState<CallThreadRef>, now: number): CallStatus {
  if (state.phase === "connecting") return "connecting";
  if (now - state.voiceAt < SPEECH_FRESH_MS) return "speaking";
  if (state.pending !== null) return "your-turn";
  if (state.muted) return "muted";
  if (now - state.heardAt < SPEECH_FRESH_MS) return "listening";
  return state.working ? "working" : "listening";
}

/** Ends William chose or expected: his hang-up and the idle timeout. */
const NORMAL_ENDS = new Set(["hung-up", "idle"]);

/**
 * The engine of a call that was cut off (a limit, an error, a dropped link), or null. Only a
 * remote engine counts: a cut-off call can continue on the local one.
 */
export function cutOffEngine(state: VoiceCallState<CallThreadRef>): VoiceCallEngine | null {
  if (state.phase !== "ended" || state.error !== null) return null;
  if (state.callEngine === null || state.callEngine === "local") return null;
  if (state.endReason === null || NORMAL_ENDS.has(state.endReason)) return null;
  return state.callEngine;
}

/** The engine of a live call whose voice connection dropped and wasn't reconnected, or null. */
export function droppedEngine(state: VoiceCallState<CallThreadRef>): VoiceCallEngine | null {
  if (state.phase !== "live" || state.link !== "dropped") return null;
  return state.callEngine === "local" ? null : state.callEngine;
}

/** Elapsed call time as m:ss. */
export function formatCallTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** One event from the voice layer's `oai-events` data channel. */
export interface VoiceDataEvent {
  readonly type?: string;
  readonly delta?: string;
  readonly reason?: string;
}

/** The voice is talking or William is heard; GPT-Live and Codex (quicksilver) name these differently. */
const VOICE_EVENTS = new Set([
  "session.output_transcript.delta",
  "output_transcript.added",
  "turn.delta",
]);
const HEARD_EVENTS = new Set(["session.input_transcript.delta", "input_transcript.added"]);

/** What a data-channel event means for the call bar. */
export function classifyVoiceEvent(event: VoiceDataEvent): "voice" | "heard" | "closed" | null {
  if (event.type === undefined) return null;
  if (VOICE_EVENTS.has(event.type)) return "voice";
  if (HEARD_EVENTS.has(event.type)) return "heard";
  if (event.type === "session.closed") return "closed";
  return null;
}

/** The fork route request: JSON in, JSON out; rejects on any failure. */
export type CallRequest<EnvironmentId extends string = string> = (
  environmentId: EnvironmentId,
  route: string,
  init?: {
    readonly method?: "GET" | "POST";
    readonly body?: string;
    readonly timeoutMs?: number;
  },
) => Promise<unknown>;

/** A WebRTC link to the voice layer (Codex or GPT-Live); audio both ways, events on a channel. */
export interface PeerLink {
  /** The local offer, with its ICE candidates gathered. */
  readonly offer: () => Promise<string>;
  readonly accept: (answerSdp: string) => Promise<void>;
  /** Resolves once the audio link is connected (ICE and DTLS); omitted, the answer counts. */
  readonly connected?: () => Promise<void>;
  /** Sends a JSON event on the `oai-events` data channel if open; returns whether it sent. */
  readonly send?: (event: Record<string, unknown>) => boolean;
  readonly stop: () => void;
}

/** The local engine's routes, as the platform's audio loop calls them. */
export interface LocalVoiceRoutes {
  /**
   * `continues`: a piece of a turn still going; the server holds it until the turn's end.
   * `alsoSaid`: turn cues just played, so their echo isn't taken as William. Resolves whether
   * the server accepted a turn.
   */
  readonly hear: (
    pcm: Float32Array,
    continues: boolean,
    alsoSaid?: ReadonlyArray<string>,
  ) => Promise<LocalHearResult | void>;
  /** One turn cue's clip in the call's voice (MP3, base64); null when it can't be rendered. */
  readonly cue?: (kind: TurnCueKind, index: number) => Promise<string | null>;
  readonly speech: (after: number) => Promise<ReadonlyArray<LocalSpeechItem>>;
  /** MP3, base64. */
  readonly audio: (id: number) => Promise<string | null>;
  /**
   * One item's MP3 from byte `from`, as the server synthesizes it; null for no such item. Older
   * servers have none, and the clip from `audio` plays instead.
   */
  readonly audioPart?: (id: number, from: number) => Promise<LocalAudioPart | null>;
  /** Tells the server William skipped the reply being read, so it drops remaining chunks and logs it. */
  readonly skip?: (itemId?: number, replyId?: string | null) => Promise<void>;
  /**
   * Every end of playback and every queued item dropped or resumed, with the reason, for the
   * server's log and the call's timeline. Fire and forget; an older server ignores it.
   */
  readonly played?: (event: LocalPlaybackEvent) => void;
}

/** Part of an item's MP3 as it is synthesized. */
export interface LocalAudioPart {
  /** Base64; "" when nothing new came within the server's wait. */
  readonly mp3: string;
  /** The byte offset to ask from next. */
  readonly next: number;
  /** No bytes follow `next`. */
  readonly done: boolean;
}

/** Why a clip stopped playing, or a queued one never played. */
export type LocalPlaybackReason =
  /** It played to its end. */
  | "finished"
  /** The mic heard William (or something loud enough) over it; `level` and `bar` say how loud. */
  | "barge-in"
  /** A barge-in became his accepted turn: what was playing or queued then is dropped. */
  | "dropped-for-turn"
  /** A barge-in turned out not to be a turn (a cough, echo, nothing heard): it plays again. */
  | "resumed"
  /** Real reply audio took over from a turn cue, or a newer cue from an older one. */
  | "superseded"
  /** A turn cue stopped for mute, an error or William talking. */
  | "cancelled"
  /** The player refused the clip. */
  | "error"
  /** The server had no audio for the item. */
  | "no-audio"
  /** The clip never reported its end and was stopped (`PLAYBACK_GUARD_MS`). */
  | "guard"
  /** The call ended while it played. */
  | "hung-up"
  /** William clicked Skip or pressed Escape to drop this reply. */
  | "skipped";

export const LOCAL_PLAYBACK_REASONS: ReadonlyArray<LocalPlaybackReason> = [
  "finished",
  "barge-in",
  "dropped-for-turn",
  "resumed",
  "superseded",
  "cancelled",
  "error",
  "no-audio",
  "guard",
  "hung-up",
  "skipped",
];

export interface LocalPlaybackEvent {
  readonly kind: "reply" | "cue";
  readonly reason: LocalPlaybackReason;
  /** The speech item's id (replies); absent for turn cues. */
  readonly itemId?: number;
  /** The words, cut to 80 characters. */
  readonly text?: string;
  /** How much of the clip played before it ended, ms. */
  readonly playedMs?: number;
  /** For a barge-in: the mic chunk's RMS and the bar it crossed, and whether the echo gate decided. */
  readonly level?: number;
  readonly bar?: number;
  readonly echoGate?: boolean;
}

export interface LocalHearResult {
  /** The server accepted a final turn and sent it on. */
  readonly turn: boolean;
  /**
   * For a piece of a turn still going: every word of the turn so far, fillers kept, for the
   * client's dynamic end of turn to judge. Older servers leave it out.
   */
  readonly soFar?: string;
  /** The voice track reacted to the turn, so no canned "received" cue plays. Older servers leave it out. */
  readonly reacted?: boolean;
  /** How much faster the call's voice plays, cues included; omitted at 1. */
  readonly rate?: number;
}

export type PlaybackEndReason = "finished" | "barge-in" | "skipped" | "guard" | "error" | "stopped";

export interface PlaybackEndEvent {
  readonly itemId: number;
  readonly replyId?: string;
  readonly reason: PlaybackEndReason;
}

/** The local engine's running audio loop. */
export interface LocalVoiceHandle {
  readonly stop: () => void;
  /** Changes the pause that ends an utterance, from the next one. */
  readonly setEndSilenceMs?: (ms: number) => void;
  /** Ends the utterance in progress now and resolves once every piece has reached the server. */
  readonly endTurn?: () => Promise<void>;
  /** Stops the current reply at once and drops the rest of its queued/streaming speech. */
  readonly skip?: () => void;
  /** Stops any turn cue now (mute). */
  readonly quietCues?: () => void;
  /** Mutes or unmutes the local loop; muting flushes any buffered utterance before cutting input. */
  readonly setMuted?: (muted: boolean) => Promise<void> | null;
}

export interface LocalSpeechItem {
  readonly id: number;
  readonly text: string;
  /** How much faster to play it, pitch kept (Read aloud's speed, for a model that ignores it). */
  readonly rate?: number;
  /** The assistant message this item belongs to, so Skip drops only that reply. */
  readonly replyId?: string;
}

/** What a client provides: its route request, microphone and audio links. */
export interface CallPlatform<Microphone, EnvironmentId extends string = string> {
  readonly request: CallRequest<EnvironmentId>;
  readonly microphone: () => Promise<Microphone>;
  readonly releaseMicrophone: (microphone: Microphone) => void;
  readonly setMicrophoneEnabled: (microphone: Microphone, enabled: boolean) => void;
  readonly openPeer: (
    microphone: Microphone,
    handlers: { readonly onEvent: (event: VoiceDataEvent) => void; readonly onFailed: () => void },
  ) => PeerLink;
  readonly openLocal: (
    microphone: Microphone,
    routes: LocalVoiceRoutes,
    handlers: {
      readonly onHeard: () => void;
      readonly onSpeaking: () => void;
      /** Playback was skipped by William: clear the call bar's speaking state at once. */
      readonly onSkipped?: () => void;
      /** One item's playback ended (finished, barge-in, skipped, guard, error, stopped). */
      readonly onPlaybackEnd?: ((event: PlaybackEndEvent) => void) | undefined;
      /** The pause that ends an utterance; omitted, the detector's default. */
      readonly endSilenceMs?: number | undefined;
      /** The words judge the wait: shorter than `endSilenceMs` for a short answer, longer mid-thought (`turnEnd.ts`). */
      readonly dynamicTurn?: boolean | undefined;
      /** Turn cues; omitted, none play. */
      readonly cues?: LocalTurnCueOptions | undefined;
      /** A clip the client couldn't play, with the reason; null once a reply plays again. */
      readonly onPlaybackProblem?: ((problem: string | null) => void) | undefined;
    },
  ) => Promise<LocalVoiceHandle>;
  /**
   * Watches the mic for William's speech on a Codex or OpenAI call: `onChange(true)` when he
   * starts and about every second while he talks, `onChange(false)` when he stops. Returns a stop.
   * Omitted (the phone), the call times his turns by the transcript alone.
   */
  readonly watchSpeech?: (
    microphone: Microphone,
    onChange: (speaking: boolean) => void,
  ) => Promise<() => void>;
  /** Whether a start failure means the microphone permission was refused. */
  readonly isMicrophoneDenied: (error: unknown) => boolean;
}

/** The smallest store the controller needs; a zustand store fits. */
export interface CallStore<Ref extends CallThreadRef> {
  readonly getState: () => VoiceCallState<Ref>;
  readonly setState: (
    next:
      | Partial<VoiceCallState<Ref>>
      | ((state: VoiceCallState<Ref>) => Partial<VoiceCallState<Ref>>),
  ) => void;
}

interface StartedCall {
  readonly callId: string;
  readonly sdp: string;
}

interface ServerCall {
  readonly live: boolean;
  /** The call's active target thread on the server; changes when switched by sidebar or agent tool. */
  readonly threadId?: string;
  readonly endReason: string | null;
  /** Why the voice connection dropped, while the server holds the call for a reconnect. */
  readonly dropped?: string | null;
  readonly voiceProblem?: string | null;
  readonly working: boolean;
  readonly pending: "approval" | "question" | null;
  readonly held?: number;
  /** Older servers leave it out. */
  readonly labelTurns?: boolean;
  readonly transcript: ReadonlyArray<CallLine>;
}

export function callStartError(error: unknown, microphoneDenied: boolean): CallError {
  if (microphoneDenied) return { kind: "microphone" };
  if (typeof error === "object" && error !== null && "body" in error) {
    const body = (error as { body?: { error?: string } }).body;
    if (typeof body?.error === "string") return { kind: "server", message: body.error };
  }
  return { kind: "start" };
}

/** Float32 PCM as base64, for a JSON body. */
export function pcmToBase64(pcm: Float32Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

/** Base64 Float32 PCM back to samples (the phone's native capture sends it this way). */
export function base64ToPcm(base64: string): Float32Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return new Float32Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 4));
}

export interface VoiceCallController<Ref extends CallThreadRef> {
  /**
   * Starts a call on a thread. Resolves once the call is live or has failed. `ringId` answers an
   * agent's ring: the server opens the call with the ring's reason and decision.
   */
  readonly startCall: (threadRef: Ref, options?: { readonly ringId?: string }) => Promise<void>;
  /**
   * After a cut-off, or while a dropped call waits, starts the same thread's call again on the
   * local engine; the words the cut-off call held open its first turn.
   */
  readonly continueOnLocal: () => Promise<void>;
  /** Reconnects a live call whose voice connection dropped, on the same microphone. */
  readonly reconnect: () => Promise<void>;
  /** Hangs up: the server closes the session; the microphone and link are released here. */
  readonly hangUp: () => Promise<void>;
  readonly setMuted: (muted: boolean) => void;
  readonly toggleMute: () => void;
  /**
   * Flushes and sends any buffered speech (local `endTurn()` or Codex/OpenAI
   * `input_audio_buffer.commit` when speech was captured) and immediately mutes the mic.
   */
  readonly flushAndMute: () => Promise<void>;
  /**
   * Changes the pause before sending on the live call, from William's next turn: the local
   * engine's detector here, and the server's end-of-turn wait. No call, nothing to do.
   */
  readonly setPause: (ms: number) => Promise<void>;
  /** "Label my turns" on or off for the live call. No call, nothing to do. */
  readonly setLabelTurns: (on: boolean) => Promise<void>;
  /** Moves the live call to another thread on the same environment without reconnecting. */
  readonly switchThread: (threadRef: Ref) => Promise<boolean>;
  /** Pins or unpins the call to its current thread so sidebar switches don't move it. */
  readonly setFollowLocked: (locked: boolean) => void;
  /**
   * William's tap (or Space): ends his turn now. The local engine first sends what it is still
   * hearing, so every word is in the turn; the server then sends it. The tap also goes to the voice
   * turn lab as a ground-truth `TurnTap`.
   */
  readonly endTurn: (source?: TurnTap["source"]) => Promise<void>;
  /** William tapped Skip (or Esc): stops the reply being read and drops the rest of it. */
  readonly skipSpeech: () => Promise<void>;
  /** Clears an ended call's bar. */
  readonly dismissCall: () => void;
  /** Clears a hang-up refusal notice while keeping the call live. */
  readonly dismissHangupError: () => void;
  /** Reads the server's state of the live call: agent at work, pending request, transcript, end. */
  readonly refreshCall: () => Promise<void>;
}

/**
 * The call's control flow over a client's platform. `platform` is read per call, so tests can
 * swap it; `onLive` and `onEnd` let a client mirror the call elsewhere (the phone's CallKit call).
 */
export function createVoiceCallController<Ref extends CallThreadRef, Microphone>(input: {
  readonly store: CallStore<Ref>;
  readonly platform: () => CallPlatform<Microphone, Ref["environmentId"]>;
  readonly engine: () => VoiceCallEngine;
  /** The pause, in ms, that ends William's turn; omitted, the server's default applies. */
  readonly endOfTurnMs?: () => number | undefined;
  /** Whether the local engine plays turn cues (the shared `turnCues` setting); omitted, none. */
  readonly turnCues?: () => boolean;
  /** Dynamic end of turn (the shared `dynamicTurn` setting); omitted, on. */
  readonly dynamicTurn?: () => boolean;
  /** Mic mode (the shared `micMode` setting); in `"push-to-talk"`, calls start muted. */
  readonly micMode?: () => VoiceMicMode;
  /** The wall clock, for the call bar's times. */
  readonly now: () => number;
  /** Where a problem that doesn't stop the call is logged (the client's console); omitted, nowhere. */
  readonly warn?: (message: string, error: unknown) => void;
  readonly onLive?: (callId: string) => void;
  readonly onEnd?: (reason: string) => void;
  /** Fired when the server moves the live call to another thread (e.g. via `voice_call_switch_thread`). */
  readonly onThreadSwitched?: (threadRef: Ref) => void;
}): VoiceCallController<Ref> {
  const { store } = input;
  interface Connection {
    readonly microphone: Microphone;
    readonly platform: CallPlatform<Microphone, Ref["environmentId"]>;
    readonly environmentId: Ref["environmentId"];
    stop: () => void;
    setEndSilenceMs: (ms: number) => void;
    quietCues?: (() => void) | undefined;
    /** The local engine's mute/flush (`LocalVoiceHandle.setMuted`). */
    setLocalMuted?: ((muted: boolean) => Promise<void> | null) | undefined;
    /** Active mute-flush uploads allowed through `routes.hear` even after `muted: true`. */
    flushingHear: number;
    /** Sends a JSON event on the active peer link's `oai-events` data channel, if open. */
    sendPeerEvent?: ((event: Record<string, unknown>) => boolean) | undefined;
    /** Whether `watchSpeech` currently hears William speaking (Codex / OpenAI). */
    micSpeaking: boolean;
    /** Reports quiet to `VOICE_MIC_ROUTE` immediately on mute if `micSpeaking` was true. */
    reportMicQuiet?: (() => void) | undefined;
    /** Whether the peer engine reported `input_audio_buffer.speech_started` without stop/commit. */
    peerBufferActive: boolean;
    /** Whether a recent `heard` transcript delta arrived since the last mute/commit. */
    peerHeardUncommitted: boolean;
    /** The local engine's flush of the utterance in progress (`LocalVoiceHandle.endTurn`). */
    endTurn?: (() => Promise<void>) | undefined;
    /** The local engine's skip of the reply currently playing (`LocalVoiceHandle.skip`). */
    skip?: (() => void) | undefined;
    /** Label-mode changes still on their way to the server; a refresh doesn't undo them. */
    labelSending: number;
    /** Thread switches still on their way to the server; a refresh doesn't undo them. */
    switching: number;
    /** Pause changes go to the server one after another, so the last one wins. */
    pauseSent: Promise<void>;
    /** Stops watching the mic for speech (Codex and OpenAI calls). */
    stopWatch: () => void;
    /** Whether this drop already had its automatic reconnect. */
    retried: boolean;
    /** The agent's ring this call answers, if any. */
    readonly ringId: string | undefined;
    /** Why the voice can't speak: the server's reason, and the client's own playback failure. */
    serverProblem: string | null;
    playbackProblem: string | null;
  }
  let connection: Connection | null = null;
  /** An optimistic hang-up still reconciling with the server; a new call waits for it first. */
  let pendingHangup: Promise<void> | null = null;
  const idle = idleVoiceCall as VoiceCallState<Ref>;

  const releaseConnection = (current: Connection | null) => {
    if (current === null) return;
    current.stopWatch();
    current.platform.releaseMicrophone(current.microphone);
    current.stop();
  };

  const release = () => {
    const current = connection;
    connection = null;
    releaseConnection(current);
  };

  const end = (reason: string) => {
    const wasActive = connection !== null || store.getState().phase === "live";
    release();
    store.setState((state) =>
      state.phase === "idle" ? state : { phase: "ended", endReason: state.endReason ?? reason },
    );
    if (wasActive) input.onEnd?.(store.getState().endReason ?? reason);
  };

  /**
   * The link closed on its own. A call the server still holds is reconnected; otherwise the
   * server's reason wins (its idle hangup also closes the link), else the link's own reason,
   * which marks a cut-off.
   */
  const endFromServer = async (current: Connection, fallback: string) => {
    if (store.getState().link === "reconnecting") return;
    const { callId } = store.getState();
    let reason = fallback;
    if (callId !== null) {
      const call = (await current.platform
        .request(
          current.environmentId,
          `${VOICE_CALL_ROUTE}?callId=${encodeURIComponent(callId)}`,
          {
            timeoutMs: 3_000,
          },
        )
        .catch(() => null)) as ServerCall | null;
      if (call?.live === true && connection === current) return linkDropped(current);
      if (call?.endReason) reason = call.endReason;
    }
    if (connection === current) end(reason);
  };

  /** The voice connection dropped under a live call: one automatic reconnect, then his choice. */
  const linkDropped = async (current: Connection) => {
    if (store.getState().link !== "up") return;
    if (current.retried) {
      store.setState({ link: "dropped" });
      return;
    }
    current.retried = true;
    await reconnectLink(current);
  };

  /** A new peer on the same microphone, attached to the same call by the server. */
  const reconnectLink = async (current: Connection) => {
    const { callId, callEngine } = store.getState();
    if (callId === null || callEngine === null || callEngine === "local") return;
    if (store.getState().link === "reconnecting") return;
    store.setState({ link: "reconnecting" });
    current.stop();
    try {
      const link = openLink(current);
      const offer = await link.offer();
      const answer = (await current.platform.request(current.environmentId, VOICE_RECONNECT_ROUTE, {
        method: "POST",
        body: JSON.stringify({ callId, sdp: offer }),
        timeoutMs: 20_000,
      })) as { readonly sdp: string };
      if (connection !== current) return;
      await link.accept(answer.sdp);
      current.retried = false;
      store.setState({ link: "up" });
    } catch {
      if (connection === current) store.setState({ link: "dropped" });
    }
  };

  /** Reports William's speech to the server, repeated while he talks; muted counts as quiet. */
  const startWatch = async (current: Connection) => {
    const watch = current.platform.watchSpeech;
    if (watch === undefined) return;
    let speaking = false;
    const report = (next: boolean) => {
      const { callId, muted } = store.getState();
      const now = next && !muted;
      if (callId === null || (!now && !speaking)) return;
      speaking = now;
      current.micSpeaking = now;
      void current.platform
        .request(current.environmentId, VOICE_MIC_ROUTE, {
          method: "POST",
          body: JSON.stringify({ callId, speaking: now }),
          timeoutMs: 3_000,
        })
        .catch(() => undefined);
    };
    current.reportMicQuiet = () => report(false);
    const stop = await watch(current.microphone, report).catch(() => null);
    if (stop === null) {
      current.reportMicQuiet = undefined;
      return;
    }
    if (connection !== current) return stop();
    current.stopWatch = () => {
      current.micSpeaking = false;
      current.reportMicQuiet = undefined;
      stop();
    };
  };

  const live = (callId: string) => {
    store.setState({ phase: "live", callId, startedAt: input.now() });
    input.onLive?.(callId);
  };

  /**
   * Tells the server the audio link is up, so the call's first words are heard: once the link
   * connects, or after `LINK_UP_WAIT_MS` (the server says them by then anyway).
   */
  const reportLinkUp = async (current: Connection, link: PeerLink, callId: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      (link.connected?.() ?? Promise.resolve()).catch(() => undefined),
      new Promise<void>((resolve) => {
        // oxlint-disable-next-line effecttsgo/global-timers -- A plain-promise controller on React clients, outside any fiber.
        timer = setTimeout(resolve, LINK_UP_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (connection !== current || store.getState().callId !== callId) return;
    await current.platform
      .request(current.environmentId, VOICE_READY_ROUTE, {
        method: "POST",
        body: JSON.stringify({ callId }),
        timeoutMs: 5_000,
      })
      .catch(() => undefined);
  };

  const requestStart = (
    platform: CallPlatform<Microphone, Ref["environmentId"]>,
    threadRef: Ref,
    engine: VoiceCallEngine,
    sdp: string,
    continues?: { readonly from: VoiceCallEngine; readonly callId: string | null },
    ringId?: string,
  ) =>
    platform.request(threadRef.environmentId, VOICE_CALL_ROUTE, {
      method: "POST",
      body: JSON.stringify({
        threadId: threadRef.threadId,
        sdp,
        engine,
        endOfTurnMs: input.endOfTurnMs?.(),
        dynamicTurn: input.dynamicTurn?.() ?? true,
        continuesFrom: continues?.from,
        continuesCallId: continues?.callId ?? undefined,
        ringId,
        // A peer call reports its audio link up; the local engine's client fetches its speech.
        reportsReady: engine === "local" ? undefined : true,
      }),
      timeoutMs: 20_000,
    }) as Promise<StartedCall>;

  /** A peer link for the connection; its close or failure goes through `endFromServer`. */
  const openLink = (current: Connection) => {
    let open = true;
    const link = current.platform.openPeer(current.microphone, {
      onEvent: (event) => {
        if (!open) return;
        if (event.type === "input_audio_buffer.speech_started") {
          current.peerBufferActive = true;
          store.setState({ heardAt: input.now() });
          return;
        }
        if (
          event.type === "input_audio_buffer.speech_stopped" ||
          event.type === "input_audio_buffer.committed" ||
          event.type === "input_audio_buffer.cleared"
        ) {
          current.peerBufferActive = false;
          return;
        }
        const kind = classifyVoiceEvent(event);
        if (kind === "voice") store.setState({ voiceAt: input.now() });
        else if (kind === "heard") {
          current.peerHeardUncommitted = true;
          store.setState({ heardAt: input.now() });
        } else if (kind === "closed") void endFromServer(current, event.reason ?? "closed");
      },
      onFailed: () => {
        if (open) void endFromServer(current, "connection-lost");
      },
    });
    current.sendPeerEvent = link.send;
    // A replaced link's late close isn't the call's.
    current.stop = () => {
      open = false;
      current.sendPeerEvent = undefined;
      current.peerBufferActive = false;
      current.peerHeardUncommitted = false;
      link.stop();
    };
    return link;
  };

  const startPeerCall = async (current: Connection, threadRef: Ref, engine: VoiceCallEngine) => {
    const link = openLink(current);
    const offer = await link.offer();
    const answer = await requestStart(
      current.platform,
      threadRef,
      engine,
      offer,
      undefined,
      current.ringId,
    );
    if (connection !== current) return;
    await link.accept(answer.sdp);
    live(answer.callId);
    void reportLinkUp(current, link, answer.callId);
    await startWatch(current);
  };

  const startLocalCall = async (
    current: Connection,
    threadRef: Ref,
    continues?: { readonly from: VoiceCallEngine; readonly callId: string | null },
  ) => {
    const { platform, environmentId } = current;
    const answer = await requestStart(platform, threadRef, "local", "", continues, current.ringId);
    if (connection !== current) return;
    const call = `callId=${encodeURIComponent(answer.callId)}`;
    const voice = await platform.openLocal(
      current.microphone,
      {
        hear: async (pcm, continues, alsoSaid) => {
          if (store.getState().muted && current.flushingHear === 0) return { turn: false };
          const heard = (await platform.request(
            environmentId,
            `${VOICE_LOCAL_ROUTE}/hear?${call}`,
            {
              method: "POST",
              body: JSON.stringify({
                callId: answer.callId,
                pcm: pcmToBase64(pcm),
                continues,
                ...(alsoSaid === undefined ? {} : { alsoSaid }),
              }),
              timeoutMs: 30_000,
            },
          )) as { turn?: boolean; soFar?: string; reacted?: boolean; rate?: number } | null;
          return {
            turn: heard?.turn === true,
            ...(typeof heard?.soFar === "string" ? { soFar: heard.soFar } : {}),
            ...(heard?.reacted === true ? { reacted: true } : {}),
            ...(typeof heard?.rate === "number" ? { rate: heard.rate } : {}),
          };
        },
        cue: async (kind, index) =>
          (
            (await platform.request(
              environmentId,
              `${VOICE_LOCAL_ROUTE}/cue?${call}&kind=${kind}&index=${index}`,
              { timeoutMs: 30_000 },
            )) as { mp3?: string } | null
          )?.mp3 ?? null,
        speech: async (after) =>
          (
            (await platform.request(
              environmentId,
              `${VOICE_LOCAL_ROUTE}/speech?${call}&after=${after}`,
            )) as { items: ReadonlyArray<LocalSpeechItem> }
          ).items,
        audio: async (id) =>
          (
            (await platform.request(environmentId, `${VOICE_LOCAL_ROUTE}/audio?${call}&id=${id}`, {
              timeoutMs: 30_000,
            })) as { mp3?: string }
          ).mp3 ?? null,
        audioPart: async (id, from) => {
          const part = (await platform.request(
            environmentId,
            `${VOICE_LOCAL_ROUTE}/audio-part?${call}&id=${id}&from=${from}`,
            { timeoutMs: 30_000 },
          )) as Partial<LocalAudioPart> | null;
          return typeof part?.mp3 === "string" && typeof part.next === "number"
            ? { mp3: part.mp3, next: part.next, done: part.done === true }
            : null;
        },
        skip: async (itemId, replyId) => {
          await platform
            .request(environmentId, VOICE_SKIP_ROUTE, {
              method: "POST",
              body: JSON.stringify({
                callId: answer.callId,
                ...(itemId === undefined ? {} : { itemId }),
                ...(replyId === undefined || replyId === null ? {} : { replyId }),
              }),
            })
            .catch(() => undefined);
        },
        played: (event) => {
          void platform
            .request(environmentId, `${VOICE_LOCAL_ROUTE}/played?${call}`, {
              method: "POST",
              body: JSON.stringify(event),
              timeoutMs: 10_000,
            })
            .catch(() => undefined);
        },
      },
      {
        onHeard: () => store.setState({ heardAt: input.now() }),
        onSpeaking: () => store.setState({ voiceAt: input.now() }),
        onSkipped: () => store.setState({ voiceAt: 0 }),
        // The call bar says so: the voice is "speaking" but nothing reaches the speakers.
        onPlaybackProblem: (problem) => {
          if (connection !== current) return;
          current.playbackProblem = problem;
          store.setState({ voiceProblem: current.serverProblem ?? problem });
        },
        endSilenceMs: input.endOfTurnMs?.(),
        dynamicTurn: input.dynamicTurn?.() ?? true,
        cues:
          input.turnCues === undefined
            ? undefined
            : {
                // Labelling, the turn waits for his tap: a "Got it" would say otherwise.
                enabled: () =>
                  input.turnCues?.() === true &&
                  !store.getState().muted &&
                  !store.getState().labelTurns,
                replyPending: () => store.getState().working,
              },
      },
    );
    if (connection !== current) {
      voice.stop();
      return;
    }
    current.stop = voice.stop;
    current.setEndSilenceMs = (ms) => voice.setEndSilenceMs?.(ms);
    current.quietCues = voice.quietCues;
    current.setLocalMuted = voice.setMuted;
    if (store.getState().muted) voice.setMuted?.(true);
    current.endTurn = voice.endTurn;
    current.skip = voice.skip;
    live(answer.callId);
  };

  const hangupRefusalMessage = (error: unknown): string => {
    if (typeof error === "object" && error !== null && "body" in error) {
      const body = (error as { body?: { error?: string } }).body;
      if (typeof body?.error === "string" && body.error.trim() !== "") return body.error;
    }
    return "Couldn't end the call. Try again.";
  };

  const hangUp = async () => {
    const previous = store.getState();
    const current = connection;
    if (previous.phase === "idle") return;
    if (previous.phase === "ended") {
      release();
      store.setState((state) => ({ ...idle, inlineBars: state.inlineBars }));
      return;
    }
    connection = null;
    if (current !== null) {
      if (!previous.muted) current.platform.setMicrophoneEnabled(current.microphone, false);
      current.quietCues?.();
    }
    store.setState((state) => ({ ...idle, inlineBars: state.inlineBars }));
    if (previous.callId === null || current === null) {
      releaseConnection(current);
      if (previous.phase === "live") input.onEnd?.("hung-up");
      return;
    }
    const run = current.platform
      .request(current.environmentId, VOICE_HANGUP_ROUTE, {
        method: "POST",
        body: JSON.stringify({ callId: previous.callId }),
      })
      .then(
        () => {
          releaseConnection(current);
          input.onEnd?.("hung-up");
        },
        (error: unknown) => {
          if (connection !== null || store.getState().phase !== "idle") {
            releaseConnection(current);
            input.warn?.("Server refused to end the previous call.", error);
            return;
          }
          connection = current;
          if (!previous.muted) current.platform.setMicrophoneEnabled(current.microphone, true);
          store.setState((state) => ({
            ...previous,
            inlineBars: state.inlineBars,
            hangupError: hangupRefusalMessage(error),
          }));
        },
      )
      .finally(() => {
        if (pendingHangup === run) pendingHangup = null;
      });
    pendingHangup = run;
    await run;
  };

  const startCall = async (
    threadRef: Ref,
    options?: {
      readonly engine?: VoiceCallEngine;
      readonly continues?: { readonly from: VoiceCallEngine; readonly callId: string | null };
      readonly ringId?: string;
    },
  ) => {
    if (store.getState().phase === "connecting") return;
    if (store.getState().phase === "live") await hangUp();
    if (pendingHangup !== null) await pendingHangup;
    if (store.getState().phase === "live" || store.getState().phase === "connecting") return;
    const { inlineBars } = store.getState();
    const engine = options?.engine ?? input.engine();
    // Before the platform: a client may shape it by the call's engine (the phone's CallKit mode).
    store.setState({ ...idle, inlineBars, phase: "connecting", threadRef, callEngine: engine });
    const platform = input.platform();
    try {
      const microphone = await platform.microphone();
      const current: Connection = {
        microphone,
        platform,
        environmentId: threadRef.environmentId,
        stop: () => undefined,
        setEndSilenceMs: () => undefined,
        flushingHear: 0,
        micSpeaking: false,
        peerBufferActive: false,
        peerHeardUncommitted: false,
        pauseSent: Promise.resolve(),
        labelSending: 0,
        switching: 0,
        stopWatch: () => undefined,
        retried: false,
        ringId: options?.ringId,
        serverProblem: null,
        playbackProblem: null,
      };
      connection = current;
      if (input.micMode?.() === "push-to-talk") {
        platform.setMicrophoneEnabled(microphone, false);
        store.setState({ muted: true });
      }
      if (engine === "local") await startLocalCall(current, threadRef, options?.continues);
      else await startPeerCall(current, threadRef, engine);
    } catch (error) {
      release();
      store.setState((state) => ({
        ...idle,
        inlineBars: state.inlineBars,
        phase: "ended",
        threadRef,
        error: callStartError(error, platform.isMicrophoneDenied(error)),
      }));
      input.onEnd?.("failed");
    }
  };

  const applyMute = (muted: boolean, forceEndTurnFallback = false): Promise<void> | null => {
    const previous = store.getState();
    const mutingNow = muted && !previous.muted;
    const current = connection;
    let pendingFlush: Promise<void> | null = null;
    if (current !== null) {
      // Cut the mic track first so no post-mute audio enters the buffer or detector.
      current.platform.setMicrophoneEnabled(current.microphone, !muted);
      if (previous.callEngine === "local") {
        if (current.setLocalMuted !== undefined) {
          const flush = current.setLocalMuted(muted);
          if (flush !== null) {
            current.flushingHear++;
            pendingFlush = flush.finally(() => {
              current.flushingHear = Math.max(0, current.flushingHear - 1);
            });
          }
        } else if (mutingNow) {
          current.quietCues?.();
          if (forceEndTurnFallback && current.endTurn !== undefined && previous.phase === "live") {
            current.flushingHear++;
            const { callId } = previous;
            pendingFlush = current
              .endTurn()
              .catch(() => undefined)
              .then(() => {
                if (connection !== current || callId === null) return;
                return current.platform
                  .request(current.environmentId, VOICE_END_TURN_ROUTE, {
                    method: "POST",
                    body: JSON.stringify({ callId }),
                  })
                  .then(
                    () => undefined,
                    () => undefined,
                  );
              })
              .finally(() => {
                current.flushingHear = Math.max(0, current.flushingHear - 1);
              });
          }
        }
      } else if (mutingNow) {
        const wasSpeaking =
          current.micSpeaking ||
          current.peerBufferActive ||
          (current.peerHeardUncommitted &&
            previous.heardAt > 0 &&
            input.now() - previous.heardAt < SPEECH_FRESH_MS);
        current.peerBufferActive = false;
        current.peerHeardUncommitted = false;
        if (current.micSpeaking) current.reportMicQuiet?.();
        if (wasSpeaking && previous.phase === "live") {
          current.sendPeerEvent?.({ type: "input_audio_buffer.commit" });
          if (previous.callId !== null) {
            pendingFlush = current.platform
              .request(current.environmentId, VOICE_END_TURN_ROUTE, {
                method: "POST",
                body: JSON.stringify({ callId: previous.callId }),
              })
              .then(
                () => undefined,
                () => undefined,
              );
          }
        }
      }
    }
    store.setState({ muted });
    return pendingFlush;
  };

  const setMuted = (muted: boolean) => {
    void applyMute(muted, false);
  };

  const flushAndMute = async () => {
    const { phase, muted } = store.getState();
    if (phase !== "live" || muted) return;
    await applyMute(true, true);
  };

  const reconnect = async () => {
    const current = connection;
    if (current === null || store.getState().phase !== "live") return;
    await reconnectLink(current);
  };

  const setPause = async (ms: number) => {
    const current = connection;
    const { callId, phase } = store.getState();
    if (current === null || callId === null || phase !== "live") return;
    const pause = clampPause(ms);
    current.setEndSilenceMs(pause);
    current.pauseSent = current.pauseSent.then(() =>
      current.platform
        .request(current.environmentId, VOICE_PAUSE_ROUTE, {
          method: "POST",
          body: JSON.stringify({ callId, endOfTurnMs: pause }),
        })
        .then(
          () => undefined,
          () => undefined,
        ),
    );
    await current.pauseSent;
  };

  const setLabelTurns = async (on: boolean) => {
    const current = connection;
    const { callId, phase } = store.getState();
    if (current === null || callId === null || phase !== "live") return;
    store.setState({ labelTurns: on });
    current.labelSending++;
    await current.platform
      .request(current.environmentId, VOICE_LABEL_TURNS_ROUTE, {
        method: "POST",
        body: JSON.stringify({ callId, on }),
      })
      .then(
        () => undefined,
        () => undefined,
      );
    current.labelSending--;
  };

  const setFollowLocked = (locked: boolean) => {
    store.setState({ followLocked: locked });
  };

  const switchThread = async (threadRef: Ref): Promise<boolean> => {
    const current = connection;
    const { callId, phase, threadRef: activeRef } = store.getState();
    if (current === null || callId === null || phase !== "live") return false;
    if (threadRef.environmentId !== current.environmentId) return false;
    if (activeRef?.threadId === threadRef.threadId) return true;
    current.switching++;
    try {
      await current.platform.request(current.environmentId, VOICE_SWITCH_ROUTE, {
        method: "POST",
        body: JSON.stringify({ callId, threadId: threadRef.threadId }),
        timeoutMs: 10_000,
      });
      if (connection !== current || store.getState().callId !== callId) return false;
      store.setState({ threadRef });
      return true;
    } catch (error) {
      input.warn?.("Could not move the voice call to that thread.", error);
      return false;
    } finally {
      current.switching--;
    }
  };

  // A server without the voice lab answers 404; the call goes on, and the miss is logged once.
  let labTapMissing = false;
  const endTurn = async (source: TurnTap["source"] = "tap") => {
    const current = connection;
    const { callId, phase } = store.getState();
    if (current === null || callId === null || phase !== "live") return;
    const tap: TurnTap = { callId, at: input.now(), source };
    const labelled = current.platform
      .request(current.environmentId, VOICE_TURN_TAP_ROUTE, {
        method: "POST",
        body: JSON.stringify(tap),
      })
      .then(
        () => undefined,
        (error: unknown) => {
          if (labTapMissing) return;
          labTapMissing = true;
          input.warn?.("Voice turn lab didn't take the tap; the call goes on.", error);
        },
      );
    await current.endTurn?.().catch(() => undefined);
    if (connection === current)
      await current.platform
        .request(current.environmentId, VOICE_END_TURN_ROUTE, {
          method: "POST",
          body: JSON.stringify({ callId }),
        })
        .then(
          () => undefined,
          () => undefined,
        );
    await labelled;
  };

  const skipSpeech = async () => {
    const current = connection;
    const { callId, phase } = store.getState();
    if (current === null || callId === null || phase !== "live") return;
    store.setState({ voiceAt: 0 });
    if (current.skip !== undefined) {
      current.skip();
      return;
    }
    await current.platform
      .request(current.environmentId, VOICE_SKIP_ROUTE, {
        method: "POST",
        body: JSON.stringify({ callId }),
      })
      .then(
        () => undefined,
        () => undefined,
      );
  };

  return {
    setLabelTurns,
    switchThread,
    setFollowLocked,
    endTurn,
    skipSpeech,
    startCall: (threadRef, options) =>
      startCall(threadRef, options?.ringId === undefined ? undefined : { ringId: options.ringId }),
    setPause,
    continueOnLocal: async () => {
      const state = store.getState();
      const from = cutOffEngine(state) ?? droppedEngine(state);
      const { threadRef, callId } = state;
      if (from === null || threadRef === null) return;
      // A dropped call still on the server ends first; its held words go to the new call.
      if (state.phase === "live") await hangUp();
      await startCall(threadRef, { engine: "local", continues: { from, callId } });
    },
    reconnect,
    hangUp,
    setMuted,
    toggleMute: () => setMuted(!store.getState().muted),
    flushAndMute,
    dismissCall: () => {
      release();
      store.setState((state) => ({ ...idle, inlineBars: state.inlineBars }));
    },
    dismissHangupError: () => {
      store.setState({ hangupError: null });
    },
    refreshCall: async () => {
      const { callId, phase } = store.getState();
      const current = connection;
      if (phase !== "live" || callId === null || current === null) return;
      const call = (await current.platform
        .request(current.environmentId, `${VOICE_CALL_ROUTE}?callId=${encodeURIComponent(callId)}`)
        .catch(() => null)) as ServerCall | null;
      if (call === null || store.getState().callId !== callId) return;
      current.serverProblem = call.voiceProblem ?? null;
      const currentRef = store.getState().threadRef;
      const serverMoved =
        call.live &&
        current.switching === 0 &&
        typeof call.threadId === "string" &&
        call.threadId !== "" &&
        currentRef !== null &&
        currentRef.threadId !== call.threadId;
      const nextThreadRef = serverMoved
        ? ({ ...currentRef, threadId: call.threadId! } as Ref)
        : undefined;
      store.setState({
        working: call.working,
        pending: call.pending,
        held: call.held ?? 0,
        transcript: call.transcript,
        voiceProblem: current.serverProblem ?? current.playbackProblem,
        ...(nextThreadRef === undefined ? {} : { threadRef: nextThreadRef }),
        ...(call.labelTurns === undefined || current.labelSending > 0
          ? {}
          : { labelTurns: call.labelTurns }),
      });
      if (nextThreadRef !== undefined) input.onThreadSwitched?.(nextThreadRef);
      if (!call.live) {
        store.setState({ endReason: call.endReason });
        end(call.endReason ?? "ended");
        return;
      }
      // The server saw the voice connection drop before the link did.
      if (call.dropped && connection === current) await linkDropped(current);
    },
  };
}

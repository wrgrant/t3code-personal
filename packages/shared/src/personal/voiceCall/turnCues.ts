/**
 * Turn cues for the local engine: short cached clips in the call's voice saying a turn landed
 * ("Got it") or the line is open while the agent works ("One moment"). No model call, message or
 * transcript; never progress or agreement. Real audio, William, mute, error or hang-up stop one.
 */
import type { VoicePlayer } from "./localVoiceLoop.ts";

export type TurnCueKind = "received" | "waiting";
export const TURN_CUE_KINDS: ReadonlyArray<TurnCueKind> = ["received", "waiting"];

/**
 * The phrases, two words or more each so the server can recognise their echo. "Received" only
 * says the words were heard; "waiting" only says the line is still open. Room to grow toward ~100.
 */
export const TURN_CUES: Readonly<Record<TurnCueKind, ReadonlyArray<string>>> = {
  received: [
    "Got it.",
    "Mm-hm.",
    "Got that.",
    "I hear you.",
    "Heard you.",
    "Mm, okay.",
    "Okay, got it.",
    "Right, got it.",
  ],
  waiting: [
    "One moment.",
    "Still here.",
    "Just a moment.",
    "Still with you.",
    "Hang on a sec.",
    "Bear with me.",
    "One sec.",
  ],
};

/** After a turn is accepted, this long with no real reply audio plays a "received" cue. */
export const RECEIVED_GRACE_MS = 600;
/** This long of silence while a reply is pending plays one "waiting" cue. */
export const WAITING_AFTER_MS = 10_000;
/** A cue played this recently is sent with each utterance, so its echo isn't taken as speech. */
export const CUE_ECHO_WINDOW_MS = 5_000;

/** Whether a phrase is one of the cues (the server trusts only these as echo hints). */
export const isTurnCueText = (text: string) =>
  TURN_CUE_KINDS.some((kind) => TURN_CUES[kind].includes(text));

export interface TurnCueClip {
  readonly kind: TurnCueKind;
  readonly index: number;
  /** MP3, base64. */
  readonly mp3: string;
}

export type TurnCueEvent =
  | {
      readonly type: "played";
      readonly kind: TurnCueKind;
      readonly text: string;
      readonly at: number;
    }
  | {
      readonly type: "skipped";
      readonly kind: TurnCueKind;
      readonly reason: string;
      readonly at: number;
    }
  | {
      readonly type: "cancelled";
      readonly kind: TurnCueKind;
      readonly reason: string;
      readonly at: number;
    };

export interface TurnCueTimers {
  readonly setTimeout: (run: () => void, ms: number) => unknown;
  readonly clearTimeout: (timer: never) => void;
}

export interface TurnCues {
  /** Adds a rendered clip (an empty `mp3` marks one that can't be rendered); clips not yet loaded are never picked. */
  readonly add: (clip: TurnCueClip) => void;
  /** The next clip still to load, or null when all are in. */
  readonly nextMissing: () => { readonly kind: TurnCueKind; readonly index: number } | null;
  readonly userSpeechStarted: () => void;
  /** William stopped talking (an utterance ended, or a noise too short to be one). */
  readonly userSpeechEnded: () => void;
  /**
   * The server accepted a final turn and sent it on. `reacted`: the voice track already
   * acknowledged it, so no "received" cue plays.
   */
  readonly turnAccepted: (reacted?: boolean) => void;
  /** The utterance wasn't a turn (echo, nothing heard, muted). */
  readonly turnRejected: () => void;
  /** Real reply audio is about to play: any cue stops first. */
  readonly realAudioStarting: () => void;
  readonly realAudioEnded: () => void;
  /** Stops a cue and forgets the turn: mute, error, reconnect, hang-up. */
  readonly cancel: (reason: string) => void;
  readonly playing: () => boolean;
  /** Cue phrases played within the echo window. */
  readonly recentTexts: () => ReadonlyArray<string>;
}

export function createTurnCues(input: {
  readonly player: VoicePlayer;
  readonly timers: TurnCueTimers;
  readonly now: () => number;
  /** The setting, and not muted; checked whenever a cue would play. */
  readonly enabled: () => boolean;
  /** Whether the agent is still working on a reply (the call's `working`); only then "waiting". */
  readonly replyPending: () => boolean;
  /** Whether real reply audio is playing right now. */
  readonly realAudioPlaying: () => boolean;
  /** A cue's audio started or stopped (the mic raises its bar while it plays). */
  readonly onCueAudio?: (playing: boolean) => void;
  readonly onEvent?: (event: TurnCueEvent) => void;
  /** The player refused a cue's clip. */
  readonly onPlayError?: (error: unknown) => void;
  readonly random?: () => number;
  readonly graceMs?: number;
  readonly waitingMs?: number;
}): TurnCues {
  const { timers, player } = input;
  const random = input.random ?? Math.random;
  const clips: Record<TurnCueKind, Map<number, string>> = {
    received: new Map(),
    waiting: new Map(),
  };
  const bags: Record<TurnCueKind, Array<number>> = { received: [], waiting: [] };
  const last: Record<TurnCueKind, number | null> = { received: null, waiting: null };
  const unavailable = new Set<string>();
  let recent: Array<{ readonly text: string; readonly at: number }> = [];

  let turnOpen = false;
  let awaitingFirstAudio = false;
  let waitingUsed = false;
  let userTalking = false;
  let cue: { readonly kind: TurnCueKind; readonly token: number } | null = null;
  let tokens = 0;
  let grace: unknown;
  let silence: unknown;

  const emit = (event: TurnCueEvent) => input.onEvent?.(event);
  const clearGrace = () => {
    if (grace !== undefined) timers.clearTimeout(grace as never);
    grace = undefined;
  };
  const clearSilence = () => {
    if (silence !== undefined) timers.clearTimeout(silence as never);
    silence = undefined;
  };

  const stopCue = (reason: string) => {
    if (cue === null) return;
    const { kind } = cue;
    cue = null;
    // Said before the audio stops, so whoever logs the end knows why.
    emit({ type: "cancelled", kind, reason, at: input.now() });
    player.stop();
    input.onCueAudio?.(false);
  };

  /** A shuffled pick from the loaded clips, never the one just played. */
  const pick = (kind: TurnCueKind): number | null => {
    const loaded = [...clips[kind].keys()];
    const choices = loaded.filter((index) => index !== last[kind]);
    if (choices.length === 0) return null;
    let bag = bags[kind].filter((index) => clips[kind].has(index) && index !== last[kind]);
    if (bag.length === 0) {
      bag = [...choices];
      for (let i = bag.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [bag[i], bag[j]] = [bag[j]!, bag[i]!];
      }
    }
    const index = bag.shift()!;
    bags[kind] = bag;
    return index;
  };

  const play = (kind: TurnCueKind) => {
    const at = input.now();
    if (!input.enabled()) return emit({ type: "skipped", kind, reason: "off", at });
    if (userTalking) return emit({ type: "skipped", kind, reason: "user-speaking", at });
    if (input.realAudioPlaying()) return emit({ type: "skipped", kind, reason: "real-audio", at });
    const index = pick(kind);
    if (index === null) return emit({ type: "skipped", kind, reason: "no-clip", at });
    const mp3 = clips[kind].get(index)!;
    const text = TURN_CUES[kind][index]!;
    stopCue("superseded");
    const token = ++tokens;
    cue = { kind, token };
    last[kind] = index;
    recent = [...recent.filter((entry) => at - entry.at < CUE_ECHO_WINDOW_MS), { text, at }];
    input.onCueAudio?.(true);
    emit({ type: "played", kind, text, at });
    void player
      .play(mp3)
      .catch((error: unknown) => input.onPlayError?.(error))
      .then(() => {
        if (cue?.token !== token) return;
        cue = null;
        input.onCueAudio?.(false);
      });
  };

  const armSilence = () => {
    clearSilence();
    if (!turnOpen || waitingUsed || userTalking) return;
    silence = timers.setTimeout(() => {
      silence = undefined;
      if (!turnOpen || waitingUsed) return;
      if (!input.replyPending()) {
        // No agent at work (a reply came, or small talk needs none): promise nothing.
        turnOpen = false;
        return;
      }
      waitingUsed = true;
      play("waiting");
    }, input.waitingMs ?? WAITING_AFTER_MS);
  };

  const forget = () => {
    clearGrace();
    clearSilence();
    turnOpen = false;
    awaitingFirstAudio = false;
  };

  return {
    add: ({ kind, index, mp3 }) => {
      if (TURN_CUES[kind][index] === undefined) return;
      if (mp3 === "") unavailable.add(`${kind}:${index}`);
      else clips[kind].set(index, mp3);
    },
    nextMissing: () => {
      for (const kind of TURN_CUE_KINDS)
        for (let index = 0; index < TURN_CUES[kind].length; index++)
          if (!clips[kind].has(index) && !unavailable.has(`${kind}:${index}`))
            return { kind, index };
      return null;
    },
    userSpeechStarted: () => {
      userTalking = true;
      stopCue("user-speech");
      clearGrace();
      clearSilence();
    },
    userSpeechEnded: () => {
      userTalking = false;
      // A noise or a piece that isn't a turn: the silence clock restarts if a reply is pending.
      armSilence();
    },
    turnAccepted: (reacted = false) => {
      stopCue("superseded");
      clearGrace();
      turnOpen = true;
      awaitingFirstAudio = !reacted;
      waitingUsed = false;
      if (userTalking) return;
      grace = timers.setTimeout(() => {
        grace = undefined;
        if (awaitingFirstAudio) play("received");
      }, input.graceMs ?? RECEIVED_GRACE_MS);
      armSilence();
    },
    turnRejected: () => armSilence(),
    realAudioStarting: () => {
      stopCue("real-audio");
      clearGrace();
      clearSilence();
      awaitingFirstAudio = false;
    },
    realAudioEnded: () => armSilence(),
    cancel: (reason) => {
      stopCue(reason);
      forget();
    },
    playing: () => cue !== null,
    recentTexts: () => {
      const at = input.now();
      return recent
        .filter((entry) => at - entry.at < CUE_ECHO_WINDOW_MS)
        .map((entry) => entry.text);
    },
  };
}

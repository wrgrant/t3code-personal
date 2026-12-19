/** Voice-activity detection for the local engine, over 100 ms chunks of 16 kHz mono PCM (the web worklet or the phone's native capture). */

import { createEchoGate, type EchoProfile, type EchoTuning } from "./echoGate.ts";

/** Chunks are 100 ms at 16 kHz, from the shared PCM worklet. Speech must last this long to start an utterance. */
const CHUNK_MS = 100;
const START_CHUNKS = 2;
/** Silence that ends an utterance unless the call sets its own (Settings › Personal). */
export const DEFAULT_END_SILENCE_MS = 1_500;
const PRE_ROLL_CHUNKS = 3;
const MIN_SPEECH_CHUNKS = 4;
/**
 * The longest stretch sent for transcription at once (30 s). A longer turn goes in pieces marked
 * `continues`, and the server joins them; only silence ends the turn.
 */
const MAX_SEGMENT_CHUNKS = 300;
/** A turn still "going" after this many pieces (5 min) is a sound the floor never learned; it ends. */
const MAX_PIECES = 10;
const BREATH_SEARCH_CHUNKS = 30;
/** Loudness over the room's noise floor that counts as speech; louder while the voice plays. */
const FLOOR_FACTOR = 3;
const MIN_THRESHOLD = 0.012;
/**
 * While the voice plays, speech must be this much louder than the room bar. The mic runs with the
 * browser's (or iOS's) echo cancellation, so what's left of the voice is faint and a low bar lets
 * William cut in at his normal level.
 */
export const PLAYING_FACTOR = 1.5;
/** While the voice plays, speech must also be this much louder than the echo heard during playback. */
export const ECHO_MARGIN = 2;

function rms(chunk: Float32Array): number {
  let energy = 0;
  for (const sample of chunk) energy += sample * sample;
  return Math.sqrt(energy / Math.max(1, chunk.length));
}

export interface UtteranceDetector {
  /**
   * Feeds one 100 ms chunk, with what the speakers played over the same 100 ms when the client has
   * it (the desktop's WebAudio player). With a reference, playback's echo is told from William by
   * the echo gate (`echoGate.ts`); without one, by loudness alone.
   */
  readonly push: (chunk: Float32Array, reference?: Float32Array) => void;
  /** Whether the voice is playing; speech must then be louder, so its echo doesn't cut in. */
  readonly setPlaying: (playing: boolean) => void;
  /** Changes the silence that ends an utterance, from now on (the one in progress too). */
  readonly setEndSilenceMs: (ms: number) => void;
  /**
   * Dynamic end of turn: the silence that ends the turn at pause `pauseId`, judged from the words
   * `onPause` sent; it may be shorter or longer than `endSilenceMs` (a trailing thought waits
   * longer). Ends the turn at once if he has already been quiet that long; ignored once he has
   * spoken again (a stale pause).
   */
  readonly judgePause: (pauseId: number, ms: number) => void;
  /**
   * Ends the utterance in progress now ("Label my turns"' tap): what was heard goes out as the
   * turn's end, however short. Nothing in progress, nothing is sent.
   */
  readonly endTurn: () => void;
}

/**
 * Speech has gaps between words and breaths; a sound that never dips for this long is the room
 * (a TV, a fan), and the floor rises to it. Without this, a steady sound louder than the quiet
 * room the floor learned counts as speech forever, and an utterance never ends.
 */
const NOISE_WINDOW_CHUNKS = 80;

/**
 * Whether a chunk is speech, over an adaptive noise floor; louder while the voice plays. While it
 * plays the floor holds still (the voice's echo isn't the room), and the gate learns the echo
 * instead: from the chunks under the bar, and from a loud chunk that turned out not to be him.
 */
function createSpeechGate() {
  let floor = MIN_THRESHOLD / FLOOR_FACTOR;
  let echo = 0;
  let playing = false;
  let levels: Array<number> = [];
  // The bar the last chunk was held to, for the playback log.
  let bar = MIN_THRESHOLD;
  return {
    bar: () => bar,
    setPlaying: (next: boolean) => {
      playing = next;
    },
    /** A loud chunk while the voice played was its echo, not William: the bar rises over it. */
    wasEcho: (level: number) => {
      if (playing) echo = Math.max(echo, level);
    },
    level: rms,
    isSpeech: (level: number) => {
      if (playing) {
        const threshold = Math.max(
          Math.max(MIN_THRESHOLD, floor * FLOOR_FACTOR) * PLAYING_FACTOR,
          echo * ECHO_MARGIN,
        );
        bar = threshold;
        const speech = level >= threshold;
        if (!speech) echo += (level - echo) * (level > echo ? 0.5 : 0.05);
        return speech;
      }
      levels = [...levels, level].slice(-NOISE_WINDOW_CHUNKS);
      if (levels.length === NOISE_WINDOW_CHUNKS) floor = Math.max(floor, Math.min(...levels));
      bar = Math.max(MIN_THRESHOLD, floor * FLOOR_FACTOR);
      const speech = level >= bar;
      // The floor follows quiet chunks quickly and loud ones barely, so speech doesn't raise it.
      if (!speech) floor += (level - floor) * (level < floor ? 0.3 : 0.05);
      return speech;
    },
  };
}

/** Quiet this long after speech means William stopped, for the call's own end-of-turn wait. */
const ACTIVITY_HANG_CHUNKS = 3;
/** How long after he stopped the mic reports quiet; the server counts his silence from then. */
export const MIC_QUIET_HANG_MS = ACTIVITY_HANG_CHUNKS * CHUNK_MS;
/** While he keeps talking, "speaking" is repeated this often, so the server knows it's current. */
const ACTIVITY_REPEAT_CHUNKS = 10;

/**
 * Whether William is speaking right now, for a call whose engine hears him remotely (Codex,
 * GPT-Live): their transcripts arrive per segment and late, so the call can't tell a pause from a
 * long phrase without this. `onChange(true)` repeats about every second while he talks.
 */
export function createSpeechActivity(handlers: { readonly onChange: (speaking: boolean) => void }) {
  const gate = createSpeechGate();
  let loud = 0;
  let quiet = 0;
  let since = 0;
  let speaking = false;
  return {
    setPlaying: gate.setPlaying,
    /** Feeds one 100 ms chunk. */
    push: (chunk: Float32Array) => {
      const speech = gate.isSpeech(gate.level(chunk));
      if (!speaking) {
        loud = speech ? loud + 1 : 0;
        if (loud < START_CHUNKS) return;
        speaking = true;
        loud = 0;
        quiet = 0;
        since = 0;
        handlers.onChange(true);
        return;
      }
      quiet = speech ? 0 : quiet + 1;
      if (quiet >= ACTIVITY_HANG_CHUNKS) {
        speaking = false;
        handlers.onChange(false);
        return;
      }
      if (++since >= ACTIVITY_REPEAT_CHUNKS) {
        since = 0;
        handlers.onChange(true);
      }
    },
  };
}

/** Energy-based voice-activity detection with an adaptive noise floor. */
/** What started an utterance: the chunk's level and the bar it crossed (the echo gate's echo estimate when it decided). */
export interface SpeechStartInfo {
  readonly level: number;
  readonly bar: number;
  readonly echoGate: boolean;
}

export function createUtteranceDetector(handlers: {
  readonly onSpeechStart: (info: SpeechStartInfo) => void;
  /** `continues`: a 30 s piece of a turn still going; the turn ends with a piece without it. */
  readonly onUtterance: (pcm: Float32Array, continues: boolean) => void;
  /** This much silence ends an utterance until its words are judged (`judgePause`). */
  readonly endSilenceMs?: number | undefined;
  /** Speech ended, whether or not it was long enough to send. */
  readonly onSpeechEnd?: () => void;
  /**
   * Dynamic end of turn: at this much silence mid-turn, what was heard goes to `onPause` as a piece
   * of the turn (`continues`), so its words can be judged while he is still quiet (`judgePause`).
   * Omitted, only `endSilenceMs` ends a turn.
   */
  readonly pauseMs?: number | undefined;
  readonly onPause?: (pcm: Float32Array, pauseId: number) => void;
  /**
   * Barge-in's first warning: `true` at the first loud chunk (100 ms) that may be William starting
   * to talk, `false` when the next one shows it wasn't. `onSpeechStart` confirms it (200 ms).
   */
  readonly onMaybeSpeech?: (maybe: boolean) => void;
  /** The echo gate's warm start for this output route (Settings › Personal › Check echo). */
  readonly echoProfile?: EchoProfile | null | undefined;
  /** The echo gate's knobs (the bench sweeps them); omitted, its defaults. */
  readonly echoTuning?: Partial<EchoTuning> | undefined;
}): UtteranceDetector {
  const chunksFor = (ms: number) => Math.max(1, Math.round(ms / CHUNK_MS));
  let endChunks = chunksFor(handlers.endSilenceMs ?? DEFAULT_END_SILENCE_MS);
  const pauseChunks = handlers.pauseMs === undefined ? null : chunksFor(handlers.pauseMs);
  // The pause whose words are out to be judged (0: none), and the wait they were judged to need.
  let pauseId = 0;
  let pausing = false;
  let judgedChunks: number | null = null;
  const gate = createSpeechGate();
  const echoGate = createEchoGate({
    warmStart: handlers.echoProfile ?? null,
    ...(handlers.echoTuning === undefined ? {} : { tuning: handlers.echoTuning }),
  });
  let loud = 0;
  // The level of the chunk that made `loud` 1, learned as echo when it stays alone.
  let firstLoud = 0;
  let quiet = 0;
  let speechChunks = 0;
  let inSpeech = false;
  let recent: Array<Float32Array> = [];
  let utterance: Array<Float32Array> = [];
  // Pieces of this turn already sent as `continues`; its end must be sent even if short.
  let continued = false;
  let pieces = 0;
  // A piece is cut at his last breath in its final 3 s, so no word is split in two.
  let lastBreath = -1;

  const joined = (chunks: ReadonlyArray<Float32Array>) => {
    const pcm = new Float32Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      pcm.set(chunk, offset);
      offset += chunk.length;
    }
    return pcm;
  };
  const send = (chunks: ReadonlyArray<Float32Array>, continues: boolean) =>
    handlers.onUtterance(joined(chunks), continues);

  const finish = (forced = false) => {
    const chunks = utterance;
    const spoken = speechChunks;
    const ends = continued;
    inSpeech = false;
    utterance = [];
    speechChunks = 0;
    quiet = 0;
    continued = false;
    pieces = 0;
    lastBreath = -1;
    pausing = false;
    judgedChunks = null;
    // After a pause piece the rest is only silence: the turn's end carries no audio to transcribe.
    if (ends && spoken === 0) send([], false);
    else if (spoken >= MIN_SPEECH_CHUNKS || ends || (forced && spoken > 0)) send(chunks, false);
    handlers.onSpeechEnd?.();
  };

  // He paused mid-turn: send what's heard so far, to be judged while he stays quiet.
  const sendPause = () => {
    pausing = true;
    judgedChunks = null;
    handlers.onPause?.(joined(utterance), ++pauseId);
    continued = true;
    utterance = [];
    speechChunks = 0;
    lastBreath = -1;
  };

  // A turn past 30 s: send what's heard so far and keep listening for its end.
  const sendPiece = () => {
    if (++pieces >= MAX_PIECES) return finish();
    const cut =
      lastBreath >= utterance.length - BREATH_SEARCH_CHUNKS ? lastBreath + 1 : utterance.length;
    send(utterance.slice(0, cut), true);
    continued = true;
    utterance = utterance.slice(cut);
    speechChunks = utterance.length;
    lastBreath = -1;
  };

  return {
    endTurn: () => {
      if (inSpeech) {
        finish(true);
        return;
      }
      if (loud > 0) {
        loud = 0;
        handlers.onMaybeSpeech?.(false);
      }
      recent = [];
    },
    setPlaying: gate.setPlaying,
    setEndSilenceMs: (ms) => {
      endChunks = chunksFor(ms);
    },
    judgePause: (id, ms) => {
      if (!inSpeech || !pausing || id !== pauseId) return;
      judgedChunks = chunksFor(ms);
      if (quiet >= judgedChunks) finish();
    },
    push: (chunk, reference) => {
      const level = gate.level(chunk);
      const echo = reference === undefined ? null : echoGate.push(chunk, reference);
      // While playback's echo is expected the gate decides; the loudness bar learns nothing then.
      const speech = echo?.active === true ? echo.speech : gate.isSpeech(level);
      const bar = echo?.active === true ? echo.echoLevel : gate.bar();
      if (!inSpeech) {
        recent = [...recent, chunk].slice(-PRE_ROLL_CHUNKS - START_CHUNKS);
        if (speech && loud === 0) {
          firstLoud = level;
          handlers.onMaybeSpeech?.(true);
        } else if (!speech && loud > 0) {
          if (echo?.active !== true) gate.wasEcho(firstLoud);
          handlers.onMaybeSpeech?.(false);
        }
        loud = speech ? loud + 1 : 0;
        if (loud >= START_CHUNKS) {
          inSpeech = true;
          utterance = recent;
          speechChunks = loud;
          recent = [];
          loud = 0;
          handlers.onSpeechStart({ level, bar, echoGate: echo?.active === true });
        }
        return;
      }
      utterance.push(chunk);
      if (speech) {
        speechChunks++;
        quiet = 0;
        // He spoke again: the pause's judgment is stale, and the turn goes on.
        pausing = false;
        judgedChunks = null;
      } else {
        quiet++;
        lastBreath = utterance.length - 1;
      }
      if (quiet >= (judgedChunks ?? endChunks)) finish();
      else if (
        pauseChunks !== null &&
        !pausing &&
        quiet >= pauseChunks &&
        (speechChunks >= MIN_SPEECH_CHUNKS || (continued && speechChunks > 0))
      )
        sendPause();
      else if (utterance.length >= MAX_SEGMENT_CHUNKS) sendPiece();
    },
  };
}

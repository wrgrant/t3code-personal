/** Voice-activity detection for the local engine, over 100 ms chunks of 16 kHz mono PCM (the web worklet or the phone's native capture). */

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
const PLAYING_FACTOR = 2.5;

function rms(chunk: Float32Array): number {
  let energy = 0;
  for (const sample of chunk) energy += sample * sample;
  return Math.sqrt(energy / Math.max(1, chunk.length));
}

export interface UtteranceDetector {
  /** Feeds one 100 ms chunk. */
  readonly push: (chunk: Float32Array) => void;
  /** Whether the voice is playing; speech must then be louder, so its echo doesn't cut in. */
  readonly setPlaying: (playing: boolean) => void;
  /** Changes the silence that ends an utterance, from now on (the one in progress too). */
  readonly setEndSilenceMs: (ms: number) => void;
  /**
   * Dynamic end of turn: the silence that ends the turn at pause `pauseId`, judged from the words
   * `onPause` sent. Ends the turn at once if he has already been quiet that long; ignored once he
   * has spoken again (a stale pause).
   */
  readonly judgePause: (pauseId: number, ms: number) => void;
}

/**
 * Speech has gaps between words and breaths; a sound that never dips for this long is the room
 * (a TV, a fan), and the floor rises to it. Without this, a steady sound louder than the quiet
 * room the floor learned counts as speech forever, and an utterance never ends.
 */
const NOISE_WINDOW_CHUNKS = 80;

/** Whether a chunk is speech, over an adaptive noise floor; louder while the voice plays. */
function createSpeechGate() {
  let floor = MIN_THRESHOLD / FLOOR_FACTOR;
  let playing = false;
  let levels: Array<number> = [];
  return {
    setPlaying: (next: boolean) => {
      playing = next;
    },
    isSpeech: (chunk: Float32Array) => {
      const level = rms(chunk);
      levels = [...levels, level].slice(-NOISE_WINDOW_CHUNKS);
      if (levels.length === NOISE_WINDOW_CHUNKS) floor = Math.max(floor, Math.min(...levels));
      const threshold =
        Math.max(MIN_THRESHOLD, floor * FLOOR_FACTOR) * (playing ? PLAYING_FACTOR : 1);
      const speech = level >= threshold;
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
      const speech = gate.isSpeech(chunk);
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
export function createUtteranceDetector(handlers: {
  readonly onSpeechStart: () => void;
  /** `continues`: a 30 s piece of a turn still going; the turn ends with a piece without it. */
  readonly onUtterance: (pcm: Float32Array, continues: boolean) => void;
  /** This much silence ends an utterance; a mid-thought pause shorter than it doesn't. */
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
}): UtteranceDetector {
  const chunksFor = (ms: number) => Math.max(1, Math.round(ms / CHUNK_MS));
  let endChunks = chunksFor(handlers.endSilenceMs ?? DEFAULT_END_SILENCE_MS);
  const pauseChunks = handlers.pauseMs === undefined ? null : chunksFor(handlers.pauseMs);
  // The pause whose words are out to be judged (0: none), and the wait they were judged to need.
  let pauseId = 0;
  let pausing = false;
  let judgedChunks: number | null = null;
  const gate = createSpeechGate();
  let loud = 0;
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

  const finish = () => {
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
    else if (spoken >= MIN_SPEECH_CHUNKS || ends) send(chunks, false);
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
    setPlaying: gate.setPlaying,
    setEndSilenceMs: (ms) => {
      endChunks = chunksFor(ms);
    },
    judgePause: (id, ms) => {
      if (!inSpeech || !pausing || id !== pauseId) return;
      judgedChunks = Math.min(endChunks, chunksFor(ms));
      if (quiet >= judgedChunks) finish();
    },
    push: (chunk) => {
      const speech = gate.isSpeech(chunk);
      if (!inSpeech) {
        recent = [...recent, chunk].slice(-PRE_ROLL_CHUNKS - START_CHUNKS);
        loud = speech ? loud + 1 : 0;
        if (loud >= START_CHUNKS) {
          inSpeech = true;
          utterance = recent;
          speechChunks = loud;
          recent = [];
          loud = 0;
          handlers.onSpeechStart();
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

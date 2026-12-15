/** Voice-activity detection for the local engine, over 100 ms chunks of 16 kHz mono PCM (the web worklet or the phone's native capture). */

/** Chunks are 100 ms at 16 kHz, from the shared PCM worklet. Speech must last this long to start an utterance. */
const CHUNK_MS = 100;
const START_CHUNKS = 2;
/** Silence that ends an utterance unless the call sets its own (Settings › Personal). */
export const DEFAULT_END_SILENCE_MS = 1_500;
const PRE_ROLL_CHUNKS = 3;
const MIN_SPEECH_CHUNKS = 4;
const MAX_UTTERANCE_CHUNKS = 300;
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
}

/** Energy-based voice-activity detection with an adaptive noise floor. */
export function createUtteranceDetector(handlers: {
  readonly onSpeechStart: () => void;
  readonly onUtterance: (pcm: Float32Array) => void;
  /** This much silence ends an utterance; a mid-thought pause shorter than it doesn't. */
  readonly endSilenceMs?: number | undefined;
}): UtteranceDetector {
  const chunksFor = (ms: number) => Math.max(1, Math.round(ms / CHUNK_MS));
  let endChunks = chunksFor(handlers.endSilenceMs ?? DEFAULT_END_SILENCE_MS);
  let floor = MIN_THRESHOLD / FLOOR_FACTOR;
  let playing = false;
  let loud = 0;
  let quiet = 0;
  let speechChunks = 0;
  let inSpeech = false;
  let recent: Array<Float32Array> = [];
  let utterance: Array<Float32Array> = [];

  const finish = () => {
    const chunks = utterance;
    const spoken = speechChunks;
    inSpeech = false;
    utterance = [];
    speechChunks = 0;
    quiet = 0;
    if (spoken < MIN_SPEECH_CHUNKS) return;
    const pcm = new Float32Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      pcm.set(chunk, offset);
      offset += chunk.length;
    }
    handlers.onUtterance(pcm);
  };

  return {
    setPlaying: (next) => {
      playing = next;
    },
    setEndSilenceMs: (ms) => {
      endChunks = chunksFor(ms);
    },
    push: (chunk) => {
      const level = rms(chunk);
      const threshold =
        Math.max(MIN_THRESHOLD, floor * FLOOR_FACTOR) * (playing ? PLAYING_FACTOR : 1);
      const speech = level >= threshold;
      // The floor follows quiet chunks quickly and loud ones barely, so speech doesn't raise it.
      if (!speech) floor += (level - floor) * (level < floor ? 0.3 : 0.05);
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
      } else quiet++;
      if (quiet >= endChunks || utterance.length >= MAX_UTTERANCE_CHUNKS) finish();
    },
  };
}

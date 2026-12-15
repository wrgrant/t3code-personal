import { createUtteranceDetector } from "./utteranceDetector.ts";
import type { LocalSpeechItem, LocalVoiceRoutes } from "./voiceCall.ts";

/**
 * The local engine's client loop, shared by the web app and the phone: finds William's utterances
 * in 100 ms chunks of 16 kHz microphone PCM, posts each for the server to transcribe (Parakeet),
 * and plays what the voice says (Kokoro MP3), stopping the moment he talks over it (barge-in).
 * Each client feeds `push` from its own capture and supplies a `VoicePlayer`.
 */

export interface VoicePlayer {
  /** Plays base64 MP3; resolves when it ends, fails, or is stopped. */
  readonly play: (mp3: string) => Promise<void>;
  readonly stop: () => void;
}

export interface LocalVoiceLoop {
  /** Feeds one 100 ms chunk of 16 kHz mono PCM. */
  readonly push: (chunk: Float32Array) => void;
  readonly stop: () => void;
  /** Changes the silence that ends an utterance, from now on. */
  readonly setEndSilenceMs: (ms: number) => void;
}

const POLL_MS = 400;
/**
 * The voice's replies are a sentence or two. A playback still "playing" after this long is stuck
 * (an audio element that never reports its end), and stops raising the echo bar over his voice.
 */
export const PLAYBACK_GUARD_MS = 30_000;

export function createLocalVoiceLoop(input: {
  readonly routes: LocalVoiceRoutes;
  readonly player: VoicePlayer;
  readonly onHeard: () => void;
  readonly onSpeaking: () => void;
  readonly onError?: (message: string) => void;
  /** Silence that ends an utterance; omitted, the detector's default. */
  readonly endSilenceMs?: number | undefined;
  readonly pollMs?: number;
  /** The client's timers; polling is a plain loop outside Effect. */
  readonly timers?: {
    readonly setTimeout: (run: () => void, ms: number) => unknown;
    readonly clearTimeout: (timer: never) => void;
  };
}): LocalVoiceLoop {
  const { player, routes } = input;
  let stopped = false;
  let lastSeen = 0;
  let queue: Array<LocalSpeechItem> = [];
  let playingItem: number | null = null;
  // Items already skipped by a barge-in.
  let skipThrough = 0;
  // Wrapped, not passed bare: a browser's timers throw "Illegal invocation" off `globalThis`.
  const timers = input.timers ?? {
    setTimeout: setTimeout.bind(globalThis),
    clearTimeout: clearTimeout.bind(globalThis),
  };
  let timer: unknown;
  let hearing: Promise<void> = Promise.resolve();
  let inFlight = 0;

  const detector = createUtteranceDetector({
    endSilenceMs: input.endSilenceMs,
    onSpeechStart: () => {
      input.onHeard();
      // Barge-in: William talking stops the voice and drops what it had queued.
      skipThrough = Math.max(lastSeen, playingItem ?? 0);
      queue = [];
      playingItem = null;
      detector.setPlaying(false);
      player.stop();
    },
    onUtterance: (pcm, continues) => {
      input.onHeard();
      // One at a time, in order: the server joins a long turn's pieces as they arrive.
      const send = () =>
        routes.hear(pcm, continues).catch((error: unknown) => {
          input.onError?.(error instanceof Error ? error.message : String(error));
        });
      inFlight++;
      hearing = (inFlight === 1 ? send() : hearing.then(send)).finally(() => {
        inFlight--;
      });
    },
  });

  const playNext = async (): Promise<void> => {
    if (stopped || playingItem !== null) return;
    const item = queue.shift();
    if (item === undefined) return;
    if (item.id <= skipThrough) return playNext();
    playingItem = item.id;
    const mp3 = await routes.audio(item.id).catch(() => null);
    if (stopped || playingItem !== item.id) return;
    if (mp3 === null) {
      playingItem = null;
      return playNext();
    }
    detector.setPlaying(true);
    input.onSpeaking();
    const guard = timers.setTimeout(() => {
      if (playingItem !== item.id) return;
      playingItem = null;
      detector.setPlaying(false);
      player.stop();
      void playNext();
    }, PLAYBACK_GUARD_MS);
    await player.play(mp3).catch(() => undefined);
    timers.clearTimeout(guard as never);
    if (playingItem !== item.id) return;
    playingItem = null;
    detector.setPlaying(false);
    return playNext();
  };

  const poll = async () => {
    if (stopped) return;
    const items = await routes.speech(lastSeen).catch(() => []);
    for (const item of items) {
      lastSeen = Math.max(lastSeen, item.id);
      if (item.id > skipThrough) queue.push(item);
    }
    if (playingItem !== null) input.onSpeaking();
    void playNext();
    if (!stopped) timer = timers.setTimeout(() => void poll(), input.pollMs ?? POLL_MS);
  };
  void poll();

  return {
    push: (chunk) => {
      if (!stopped) detector.push(chunk);
    },
    setEndSilenceMs: detector.setEndSilenceMs,
    stop: () => {
      stopped = true;
      if (timer !== undefined) timers.clearTimeout(timer as never);
      playingItem = null;
      player.stop();
    },
  };
}

import { DYNAMIC_PAUSE_MS, turnWaitMs } from "./turnEnd.ts";
import { createTurnCues, type TurnCues } from "./turnCues.ts";
import { createUtteranceDetector, DEFAULT_END_SILENCE_MS } from "./utteranceDetector.ts";
import type {
  LocalHearResult,
  LocalSpeechItem,
  LocalTurnCueOptions,
  LocalVoiceRoutes,
} from "./voiceCall.ts";

/**
 * The local engine's client loop, shared by the web app and the phone: posts William's utterances
 * for Parakeet and plays the voice's replies and turn cues, never over him (barge-in ducks at
 * 100 ms and stops at 200 ms; no reply starts while he talks). Each client feeds `push`.
 */

export interface VoicePlayer {
  /** Plays base64 MP3; resolves when it ends or is stopped, rejects when it can't play. */
  readonly play: (mp3: string) => Promise<void>;
  readonly stop: () => void;
  /**
   * Turns the playing clip down (`true`) or back up, at once: barge-in's first 100 ms, before
   * William's speech is confirmed. Optional; a player without it is only stopped.
   */
  readonly duck?: (ducked: boolean) => void;
}

export interface LocalVoiceLoop {
  /** Feeds one 100 ms chunk of 16 kHz mono PCM. */
  readonly push: (chunk: Float32Array) => void;
  readonly stop: () => void;
  /** Changes the silence that ends an utterance, from now on. */
  readonly setEndSilenceMs: (ms: number) => void;
  /** Stops any turn cue now and forgets the turn (mute). */
  readonly quietCues: () => void;
  /**
   * Ends the utterance in progress now (William's tap) and resolves once every piece of his turn
   * has been heard by the server, so the tap that follows sends all of it.
   */
  readonly endTurn: () => Promise<void>;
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
  /**
   * A reply or cue the player couldn't play, with the reason; null once a reply plays through
   * after one. Without it a refused clip passes in silence while the call shows "speaking".
   */
  readonly onPlaybackProblem?: ((problem: string | null) => void) | undefined;
  /** Silence that ends an utterance; omitted, the detector's default. */
  readonly endSilenceMs?: number | undefined;
  /**
   * Dynamic end of turn (`turnEnd.ts`): at a short pause the words so far are heard and judged; a
   * short finished answer ends the turn sooner than `endSilenceMs`, a long or trailing one later.
   */
  readonly dynamicTurn?: boolean | undefined;
  readonly pollMs?: number;
  /** Turn cues; omitted, none play. */
  readonly cues?: LocalTurnCueOptions | undefined;
  /** The clock turn cues read; defaults to `Date.now`. */
  readonly now?: () => number;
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
  // Real reply audio is in the player (not a cue).
  let realPlaying = false;
  // A turn cue is in the player.
  let cuePlaying = false;
  // William is mid-utterance: nothing new starts playing until he stops.
  let userSpeaking = false;
  let detectorRef: { setPlaying: (playing: boolean) => void } | null = null;
  let playbackProblem = false;
  const playbackFailed = (what: string, error: unknown) => {
    playbackProblem = true;
    const reason =
      error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "unknown");
    input.onPlaybackProblem?.(`Couldn't play ${what}: ${reason}`);
  };
  const cueOptions = input.cues;
  const cues: TurnCues | null =
    cueOptions === undefined
      ? null
      : createTurnCues({
          player,
          timers,
          now: input.now ?? Date.now,
          enabled: cueOptions.enabled,
          replyPending: cueOptions.replyPending,
          realAudioPlaying: () => realPlaying,
          onPlayError: (error) => playbackFailed("a turn cue", error),
          onCueAudio: (playing) => {
            cuePlaying = playing;
            if (!realPlaying) detectorRef?.setPlaying(playing);
          },
          ...(cueOptions.onEvent === undefined ? {} : { onEvent: cueOptions.onEvent }),
        });
  let cueLoading = false;
  /** Loads one missing cue clip at a time, only while nothing real is playing or being fetched. */
  const loadCue = () => {
    if (cues === null || cueLoading || stopped || routes.cue === undefined) return;
    if (playingItem !== null || queue.length > 0 || inFlight > 0) return;
    if (!cueOptions!.enabled()) return;
    const next = cues.nextMissing();
    if (next === null) return;
    cueLoading = true;
    void routes
      .cue(next.kind, next.index)
      .catch(() => null)
      .then((mp3) => {
        cueLoading = false;
        // A clip that can't be rendered is marked so, and not asked for again this call.
        cues.add({ ...next, mp3: mp3 ?? "" });
      });
  };

  let endSilenceMs = input.endSilenceMs ?? DEFAULT_END_SILENCE_MS;
  /** Posts one piece of what he said; pieces go one at a time, in order, as the server joins them. */
  const post = (
    pcm: Float32Array,
    continues: boolean,
    after?: (result: LocalHearResult | void) => void,
  ) => {
    input.onHeard();
    const alsoSaid = cues?.recentTexts() ?? [];
    const send = () =>
      routes.hear(pcm, continues, alsoSaid.length > 0 ? alsoSaid : undefined).then(
        (result) => {
          if (stopped) return;
          after?.(result);
          if (continues) return;
          if (result?.turn === true) cues?.turnAccepted(result.reacted === true);
          else cues?.turnRejected();
        },
        (error: unknown) => {
          cues?.cancel("error");
          input.onError?.(error instanceof Error ? error.message : String(error));
        },
      );
    inFlight++;
    hearing = (inFlight === 1 ? send() : hearing.then(send)).finally(() => {
      inFlight--;
    });
  };

  const detector = createUtteranceDetector({
    endSilenceMs: input.endSilenceMs,
    pauseMs: input.dynamicTurn === true ? DYNAMIC_PAUSE_MS : undefined,
    // Unjudged words (a failed request, an older server) keep the whole pause.
    onPause: (pcm, pauseId) =>
      post(pcm, true, (result) => {
        const soFar = result?.soFar;
        detector.judgePause(
          pauseId,
          soFar === undefined ? endSilenceMs : turnWaitMs(soFar, endSilenceMs),
        );
      }),
    // Ducked at once, so even the 100 ms before barge-in confirms him isn't talked over.
    onMaybeSpeech: (maybe) => player.duck?.(maybe && (realPlaying || cuePlaying)),
    onSpeechStart: () => {
      userSpeaking = true;
      cues?.userSpeechStarted();
      input.onHeard();
      // Barge-in: William talking stops the voice and drops what it had queued.
      skipThrough = Math.max(lastSeen, playingItem ?? 0);
      queue = [];
      playingItem = null;
      realPlaying = false;
      detector.setPlaying(false);
      player.stop();
    },
    onSpeechEnd: () => {
      userSpeaking = false;
      cues?.userSpeechEnded();
      void playNext();
    },
    onUtterance: (pcm, continues) => {
      // His turn is in: what the voice said while he talked answered less than he has now said.
      if (!continues) {
        skipThrough = Math.max(skipThrough, lastSeen);
        queue = [];
      }
      post(pcm, continues);
    },
  });
  detectorRef = detector;

  const playNext = async (): Promise<void> => {
    // A reply never starts over him: it waits until he stops, and is dropped if he took a turn.
    if (stopped || playingItem !== null || userSpeaking) return;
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
    // Real audio preempts a cue: the cue stops before the reply starts.
    cues?.realAudioStarting();
    realPlaying = true;
    detector.setPlaying(true);
    input.onSpeaking();
    const guard = timers.setTimeout(() => {
      if (playingItem !== item.id) return;
      playingItem = null;
      realPlaying = false;
      detector.setPlaying(false);
      player.stop();
      cues?.realAudioEnded();
      void playNext();
    }, PLAYBACK_GUARD_MS);
    const played = await player.play(mp3).then(
      () => true,
      (error: unknown) => {
        playbackFailed("the reply", error);
        return false;
      },
    );
    timers.clearTimeout(guard as never);
    if (played && playbackProblem && playingItem === item.id) {
      playbackProblem = false;
      input.onPlaybackProblem?.(null);
    }
    if (playingItem !== item.id) return;
    playingItem = null;
    realPlaying = false;
    detector.setPlaying(false);
    if (queue.length === 0) cues?.realAudioEnded();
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
    loadCue();
    if (!stopped) timer = timers.setTimeout(() => void poll(), input.pollMs ?? POLL_MS);
  };
  void poll();

  return {
    push: (chunk) => {
      if (!stopped) detector.push(chunk);
    },
    setEndSilenceMs: (ms) => {
      endSilenceMs = ms;
      detector.setEndSilenceMs(ms);
    },
    quietCues: () => cues?.cancel("muted"),
    endTurn: () => {
      if (!stopped) detector.endTurn();
      return hearing.catch(() => undefined);
    },
    stop: () => {
      cues?.cancel("hung-up");
      stopped = true;
      if (timer !== undefined) timers.clearTimeout(timer as never);
      playingItem = null;
      player.stop();
    },
  };
}

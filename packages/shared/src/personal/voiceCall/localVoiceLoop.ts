import { DYNAMIC_PAUSE_MS, turnWaitMs } from "./turnEnd.ts";
import { createTurnCues, type TurnCues } from "./turnCues.ts";
import { createUtteranceDetector, DEFAULT_END_SILENCE_MS } from "./utteranceDetector.ts";
import type {
  LocalHearResult,
  LocalSpeechItem,
  LocalTurnCueOptions,
  LocalVoiceRoutes,
  PlaybackEndEvent,
} from "./voiceCall.ts";

/**
 * The local engine's client loop, shared by the web app and the phone: posts William's utterances
 * for Parakeet and plays the voice's replies and turn cues, never over him (barge-in ducks at
 * 100 ms and stops at 200 ms; no reply starts while he talks). Each client feeds `push`.
 */

export interface VoicePlayer {
  /** Plays base64 MP3; resolves when it ends or is stopped, rejects when it can't play. */
  readonly play: (mp3: string) => Promise<void>;
  /**
   * Plays one MP3 as its parts arrive (base64): `first`, then each `next` until it gives null.
   * Resolves when it ends or is stopped. Optional; a player without it plays whole clips.
   */
  readonly playStream?: (first: string, next: () => Promise<string | null>) => Promise<void>;
  /**
   * Plays every clip, stream and cue from now on this much faster, pitch kept. Optional; a player
   * without it plays at 1.
   */
  readonly setRate?: (rate: number) => void;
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
  /** Stops the reply playing now and drops the rest of its queued/streaming speech, without barge-in. */
  readonly skip: () => void;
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
  readonly onSkipped?: () => void;
  readonly onPlaybackEnd?: ((event: PlaybackEndEvent) => void) | undefined;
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
  let playingReplyId: string | null = null;
  // Items already skipped by a barge-in.
  let skipThrough = 0;
  // Replies William explicitly skipped: only items of these replies are dropped; later replies play.
  const skippedReplies = new Set<string>();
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
  /**
   * Each item's audio, asked for before its turn to play: the next item is fetched (and, on the
   * server, already synthesized) while this one plays, so it starts the moment this one ends.
   */
  const fetched = new Map<number, ItemSource>();
  const streams = input.routes.audioPart !== undefined && input.player.playStream !== undefined;
  const fetchItem = (id: number): ItemSource => {
    let source = fetched.get(id);
    if (source === undefined) {
      source = streams ? openPartStream(input.routes, id) : clipSource(input.routes, id);
      fetched.set(id, source);
    }
    return source;
  };
  /** Forgets fetched audio for items that won't play. */
  const dropFetched = (through: number) => {
    for (const [id, source] of fetched)
      if (id <= through) {
        source.cancel();
        fetched.delete(id);
      }
  };
  const prefetch = () => {
    const next = queue.find(
      (item) =>
        item.id > skipThrough && (item.replyId === undefined || !skippedReplies.has(item.replyId)),
    );
    if (next !== undefined) fetchItem(next.id);
  };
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
          if (result !== undefined) player.setRate?.(result.rate ?? 1);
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
      if (playingItem !== null)
        input.onPlaybackEnd?.({
          itemId: playingItem,
          ...(playingReplyId === null ? {} : { replyId: playingReplyId }),
          reason: "barge-in",
        });
      // Barge-in: William talking stops the voice and drops what it had queued.
      skipThrough = Math.max(lastSeen, playingItem ?? 0);
      queue = [];
      dropFetched(skipThrough);
      playingItem = null;
      playingReplyId = null;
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
        dropFetched(skipThrough);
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
    if (item.replyId !== undefined && skippedReplies.has(item.replyId)) return playNext();
    playingItem = item.id;
    playingReplyId = item.replyId ?? null;
    const source = fetchItem(item.id);
    let first = await source.first();
    // A server without parts, or a stream that failed before any audio: the whole clip.
    const whole = source.kind === "stream" && first === null;
    if (whole && !stopped && playingItem === item.id)
      first = await routes.audio(item.id).catch(() => null);
    if (stopped || playingItem !== item.id) return;
    if (first === null) {
      fetched.delete(item.id);
      playingItem = null;
      playingReplyId = null;
      return playNext();
    }
    prefetch();
    player.setRate?.(item.rate ?? 1);
    // Real audio preempts a cue: the cue stops before the reply starts.
    cues?.realAudioStarting();
    realPlaying = true;
    detector.setPlaying(true);
    input.onSpeaking();
    const guard = timers.setTimeout(() => {
      if (playingItem !== item.id) return;
      input.onPlaybackEnd?.({
        itemId: item.id,
        ...(item.replyId === undefined ? {} : { replyId: item.replyId }),
        reason: "guard",
      });
      playingItem = null;
      playingReplyId = null;
      realPlaying = false;
      detector.setPlaying(false);
      player.stop();
      cues?.realAudioEnded();
      void playNext();
    }, PLAYBACK_GUARD_MS);
    const playing =
      source.kind === "stream" && !whole && player.playStream !== undefined
        ? player.playStream(first, source.next)
        : player.play(first);
    const played = await playing.then(
      () => true,
      (error: unknown) => {
        playbackFailed("the reply", error);
        return false;
      },
    );
    timers.clearTimeout(guard as never);
    fetched.delete(item.id);
    if (played && playbackProblem && playingItem === item.id) {
      playbackProblem = false;
      input.onPlaybackProblem?.(null);
    }
    if (playingItem !== item.id) return;
    input.onPlaybackEnd?.({
      itemId: item.id,
      ...(item.replyId === undefined ? {} : { replyId: item.replyId }),
      reason: played ? "finished" : "error",
    });
    playingItem = null;
    playingReplyId = null;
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
      if (
        item.id > skipThrough &&
        (item.replyId === undefined || !skippedReplies.has(item.replyId))
      )
        queue.push(item);
    }
    if (playingItem !== null) {
      input.onSpeaking();
      prefetch();
    }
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
    skip: () => {
      if (stopped || (playingItem === null && !realPlaying)) return;
      const skippedItemId = playingItem;
      const skippedReply = playingReplyId;
      playingItem = null;
      playingReplyId = null;
      realPlaying = false;
      detector.setPlaying(false);
      player.stop();
      if (skippedItemId !== null) {
        const source = fetched.get(skippedItemId);
        if (source !== undefined) {
          source.cancel();
          fetched.delete(skippedItemId);
        }
      }
      if (skippedReply !== null) {
        skippedReplies.add(skippedReply);
        const kept: Array<LocalSpeechItem> = [];
        for (const item of queue) {
          if (item.replyId === skippedReply) {
            const source = fetched.get(item.id);
            if (source !== undefined) {
              source.cancel();
              fetched.delete(item.id);
            }
          } else {
            kept.push(item);
          }
        }
        queue = kept;
      }
      if (skippedItemId !== null)
        input.onPlaybackEnd?.({
          itemId: skippedItemId,
          ...(skippedReply === null ? {} : { replyId: skippedReply }),
          reason: "skipped",
        });
      void routes.skip?.(skippedItemId ?? undefined, skippedReply).catch(() => undefined);
      input.onSkipped?.();
      if (queue.length === 0) cues?.realAudioEnded();
      else void playNext();
    },
    stop: () => {
      cues?.cancel("hung-up");
      stopped = true;
      if (timer !== undefined) timers.clearTimeout(timer as never);
      if (playingItem !== null)
        input.onPlaybackEnd?.({
          itemId: playingItem,
          ...(playingReplyId === null ? {} : { replyId: playingReplyId }),
          reason: "stopped",
        });
      playingItem = null;
      playingReplyId = null;
      dropFetched(Number.POSITIVE_INFINITY);
      player.stop();
    },
  };
}

/** One item's audio as the loop plays it: a whole clip, or parts as they are synthesized. */
type ItemSource =
  | {
      readonly kind: "clip";
      /** The clip; null when there is none. */
      readonly first: () => Promise<string | null>;
      readonly cancel: () => void;
    }
  | {
      readonly kind: "stream";
      /** The first part with audio; null when the item has none (or the server no parts). */
      readonly first: () => Promise<string | null>;
      /** Each later part, in order; null at the end. */
      readonly next: () => Promise<string | null>;
      readonly cancel: () => void;
    };

function clipSource(routes: LocalVoiceRoutes, id: number): ItemSource {
  const mp3 = routes.audio(id).catch(() => null);
  return { kind: "clip", first: () => mp3, cancel: () => undefined };
}

/** Reads an item's parts from the server ahead of the player, keeping them until asked for. */
function openPartStream(routes: LocalVoiceRoutes, id: number): ItemSource {
  const parts: Array<string> = [];
  let ended = false;
  let cancelled = false;
  let read = 0;
  let wake: (() => void) | null = null;
  const woken = () => {
    const resume = wake;
    wake = null;
    resume?.();
  };
  void (async () => {
    let from = 0;
    while (!ended && !cancelled) {
      const part = await routes.audioPart!(id, from).catch(() => null);
      if (part === null) ended = true;
      else {
        if (part.mp3 !== "") parts.push(part.mp3);
        from = part.next;
        ended = part.done;
      }
      woken();
    }
  })();
  const next = async (): Promise<string | null> => {
    while (read >= parts.length && !ended && !cancelled)
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    return !cancelled && read < parts.length ? parts[read++]! : null;
  };
  return {
    kind: "stream",
    first: next,
    next,
    cancel: () => {
      cancelled = true;
      woken();
    },
  };
}

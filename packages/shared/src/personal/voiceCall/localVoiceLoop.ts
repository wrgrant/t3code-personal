import { DYNAMIC_PAUSE_MS, turnWaitMs } from "./turnEnd.ts";
import { createTurnCues, type TurnCues } from "./turnCues.ts";
import { createUtteranceDetector, DEFAULT_END_SILENCE_MS } from "./utteranceDetector.ts";
import type { EchoProfile } from "./echoGate.ts";
import type {
  LocalHearResult,
  LocalPlaybackEvent,
  LocalSpeechItem,
  LocalTurnCueOptions,
  LocalVoiceRoutes,
  PlaybackEndEvent,
} from "./voiceCall.ts";

/**
 * The local engine's client loop, shared by the web app and the phone: posts William's utterances
 * and plays the voice's replies and cues, never over him. A barge-in sets the clip and its queue
 * aside until the server says whether he took a turn; anything else resumes them.
 */

export interface VoicePlayer {
  /**
   * Plays base64 MP3 from `fromMs` (default 0); resolves when it ends or is stopped, rejects when
   * it can't play.
   */
  readonly play: (mp3: string, fromMs?: number) => Promise<void>;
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
  /** How far into the playing clip it is, ms; optional (a resumed clip then starts over). */
  readonly positionMs?: () => number;
  /** The playing clip's length once known, ms; optional (the guard then waits its fixed time). */
  readonly durationMs?: () => number | null;
}

export interface LocalVoiceLoop {
  /**
   * Feeds one 100 ms chunk of 16 kHz mono PCM, with what the speakers played over the same 100 ms
   * when the client has it (the echo gate's reference).
   */
  readonly push: (chunk: Float32Array, reference?: Float32Array) => void;
  readonly stop: () => void;
  /** Changes the silence that ends an utterance, from now on. */
  readonly setEndSilenceMs: (ms: number) => void;
  /** Stops any turn cue now and forgets the turn (mute). */
  readonly quietCues: () => void;
  /**
   * Mutes or unmutes mic input to the loop. Muting immediately ignores subsequent chunks, flushes
   * any utterance in progress so it finishes and sends, and cancels turn cues. Returns a promise
   * that settles once any in-flight/flushed turn reaches the server, or null when silent.
   */
  readonly setMuted: (muted: boolean) => Promise<void> | null;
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
 * A clip whose length the player can't tell, still "playing" after this long, is stuck (an audio
 * element that never reports its end), and stops raising the echo bar over his voice. A clip of
 * known length gets its length plus `GUARD_SLACK_MS`.
 */
export const PLAYBACK_GUARD_MS = 30_000;
const GUARD_SLACK_MS = 5_000;
/** A resumed clip starts this much before where it stopped, so the cut word is heard whole. */
export const RESUME_REWIND_MS = 700;

const excerpt = (text: string) => (text.length > 80 ? `${text.slice(0, 79)}…` : text);

interface Playing {
  readonly item: LocalSpeechItem;
  readonly startedAt: number;
  readonly fromMs: number;
}

/** What a barge-in put aside until his words are judged a turn or not. */
interface SetAside {
  readonly item: LocalSpeechItem | null;
  readonly resumeFromMs: number;
  readonly queue: Array<LocalSpeechItem & { readonly fromMs?: number }>;
}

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
  /** The echo gate's warm start for this output route (Settings › Personal › Check echo). */
  readonly echoProfile?: EchoProfile | null | undefined;
  /** The clock turn cues and the playback log read; defaults to `Date.now`. */
  readonly now?: () => number;
  /** The client's timers; polling is a plain loop outside Effect. */
  readonly timers?: {
    readonly setTimeout: (run: () => void, ms: number) => unknown;
    readonly clearTimeout: (timer: never) => void;
  };
}): LocalVoiceLoop {
  const { player, routes } = input;
  const now = input.now ?? Date.now;
  let stopped = false;
  let muted = false;
  let lastSeen = 0;
  let queue: Array<LocalSpeechItem & { readonly fromMs?: number }> = [];
  let playing: Playing | null = null;
  // Items dropped for a turn: never queued again.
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
  // A barge-in's set-aside audio, until his words are judged.
  let setAside: SetAside | null = null;
  // Final utterances posted whose verdict (turn or not) hasn't come back.
  let verdictsPending = 0;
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

  const log = (event: LocalPlaybackEvent) => {
    try {
      routes.played?.(event);
    } catch {
      // The log never stops the call.
    }
  };
  const playedMs = (entry: Playing) =>
    Math.max(0, Math.round(player.positionMs?.() ?? entry.fromMs + now() - entry.startedAt));
  const replyEvent = (
    item: LocalSpeechItem,
    reason: LocalPlaybackEvent["reason"],
    extra: Partial<LocalPlaybackEvent> = {},
  ): LocalPlaybackEvent => ({
    kind: "reply",
    reason,
    itemId: item.id,
    text: excerpt(item.text),
    ...extra,
  });

  const playbackFailed = (what: string, error: unknown) => {
    playbackProblem = true;
    const reason =
      error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "unknown");
    input.onPlaybackProblem?.(`Couldn't play ${what}: ${reason}`);
  };
  const cueOptions = input.cues;
  // Why the cue in the player is ending, set by a cancellation before its play settles.
  let cueEnd: { readonly reason: LocalPlaybackEvent["reason"]; readonly text: string } | null =
    null;
  let cueText = "";
  const cues: TurnCues | null =
    cueOptions === undefined
      ? null
      : createTurnCues({
          player,
          timers,
          now,
          enabled: cueOptions.enabled,
          replyPending: cueOptions.replyPending,
          realAudioPlaying: () => realPlaying,
          onPlayError: (error) => {
            cueEnd = { reason: "error", text: cueText };
            playbackFailed("a turn cue", error);
          },
          onCueAudio: (on) => {
            cuePlaying = on;
            if (!realPlaying) detectorRef?.setPlaying(on);
            if (on) return;
            const end = cueEnd ?? { reason: "finished" as const, text: cueText };
            cueEnd = null;
            log({ kind: "cue", reason: end.reason, text: end.text });
          },
          onEvent: (event) => {
            if (event.type === "played") cueText = event.text;
            if (event.type === "cancelled")
              cueEnd = {
                reason:
                  event.reason === "real-audio" || event.reason === "superseded"
                    ? "superseded"
                    : event.reason === "user-speech"
                      ? "barge-in"
                      : event.reason === "hung-up"
                        ? "hung-up"
                        : "cancelled",
                text: cueText,
              };
            cueOptions.onEvent?.(event);
          },
        });
  let cueLoading = false;
  /** Loads one missing cue clip at a time, only while nothing real is playing or being fetched. */
  const loadCue = () => {
    if (cues === null || cueLoading || stopped || routes.cue === undefined) return;
    if (playing !== null || queue.length > 0 || inFlight > 0) return;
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

  /** His words were judged: a turn drops what the barge-in set aside; anything else resumes it. */
  const settleSetAside = (turn: boolean) => {
    const aside = setAside;
    setAside = null;
    if (aside === null) return;
    const items = [...(aside.item === null ? [] : [aside.item]), ...aside.queue];
    if (turn) {
      for (const item of items) {
        skipThrough = Math.max(skipThrough, item.id);
        log(replyEvent(item, "dropped-for-turn"));
      }
      dropFetched(skipThrough);
      return;
    }
    if (aside.item !== null) {
      // A resumed clip seeks into the whole MP3 rather than resuming an aborted stream.
      fetched.get(aside.item.id)?.cancel();
      fetched.delete(aside.item.id);
      log(replyEvent(aside.item, "resumed", { playedMs: aside.resumeFromMs }));
    }
    const resumed = aside.item === null ? [] : [{ ...aside.item, fromMs: aside.resumeFromMs }];
    queue = [
      ...resumed,
      ...aside.queue,
      ...queue.filter((item) => !items.some((i) => i.id === item.id)),
    ];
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
    if (!continues) verdictsPending++;
    const verdict = (turn: boolean) => {
      if (continues) return;
      verdictsPending--;
      settleSetAside(turn);
      void playNext();
    };
    const send = () =>
      routes.hear(pcm, continues, alsoSaid.length > 0 ? alsoSaid : undefined).then(
        (result) => {
          if (stopped) return;
          if (result !== undefined) player.setRate?.(result.rate ?? 1);
          after?.(result);
          verdict(result?.turn === true);
          if (continues) return;
          if (result?.turn === true) cues?.turnAccepted(result.reacted === true);
          else cues?.turnRejected();
        },
        (error: unknown) => {
          // Unheard: whatever was set aside plays on rather than being lost.
          verdict(false);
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
    echoProfile: input.echoProfile,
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
    onSpeechStart: (info) => {
      userSpeaking = true;
      cues?.userSpeechStarted();
      input.onHeard();
      // Barge-in: the voice stops at once; what it was saying, and its queue, wait for his verdict.
      // Replies only queued (nothing audible) just wait for him to finish.
      const current = playing;
      if (current !== null) {
        const position = realPlaying ? playedMs(current) : 0;
        if (realPlaying) {
          log(
            replyEvent(current.item, "barge-in", {
              playedMs: position,
              level: round(info.level),
              bar: round(info.bar),
              echoGate: info.echoGate,
            }),
          );
          input.onPlaybackEnd?.({
            itemId: current.item.id,
            ...(current.item.replyId === undefined ? {} : { replyId: current.item.replyId }),
            reason: "barge-in",
          });
        }
        setAside = {
          item: current.item,
          resumeFromMs: Math.max(0, position - RESUME_REWIND_MS),
          queue: [...queue],
        };
        queue = [];
      }
      playing = null;
      realPlaying = false;
      detector.setPlaying(false);
      player.stop();
    },
    onSpeechEnd: () => {
      userSpeaking = false;
      cues?.userSpeechEnded();
      // Too short to send (a cough, a click, an echo spike): not a turn, so the voice goes on.
      if (verdictsPending === 0 && inFlight === 0) settleSetAside(false);
      void playNext();
    },
    onUtterance: (pcm, continues) => post(pcm, continues),
  });
  detectorRef = detector;

  const playNext = async (): Promise<void> => {
    // A reply never starts over him, nor before his last words are judged.
    if (stopped || playing !== null || userSpeaking || verdictsPending > 0) return;
    const item = queue.shift();
    if (item === undefined) return;
    if (item.id <= skipThrough) return playNext();
    if (item.replyId !== undefined && skippedReplies.has(item.replyId)) return playNext();
    const fromMs = item.fromMs ?? 0;
    const entry: Playing = { item, startedAt: now(), fromMs };
    playing = entry;
    const source = fromMs > 0 ? clipSource(routes, item.id) : fetchItem(item.id);
    let first = await source.first();
    // A server without parts, or a stream that failed before any audio: the whole clip.
    const whole = source.kind === "stream" && first === null;
    if (whole && !stopped && playing === entry)
      first = await routes.audio(item.id).catch(() => null);
    if (stopped || playing !== entry) return;
    if (first === null) {
      fetched.delete(item.id);
      playing = null;
      log(replyEvent(item, "no-audio"));
      return playNext();
    }
    prefetch();
    player.setRate?.(item.rate ?? 1);
    // Real audio preempts a cue: the cue stops before the reply starts.
    cues?.realAudioStarting();
    realPlaying = true;
    detector.setPlaying(true);
    input.onSpeaking();
    const started: Playing = { item, startedAt: now(), fromMs };
    playing = started;
    let guard: unknown;
    const armGuard = (ms: number) => {
      guard = timers.setTimeout(() => {
        if (playing !== started) return;
        const length = player.durationMs?.() ?? null;
        const elapsed = now() - started.startedAt;
        // A long clip of known length is still playing: wait out its end.
        if (length !== null && elapsed < length - fromMs + GUARD_SLACK_MS)
          return armGuard(length - fromMs + GUARD_SLACK_MS - elapsed);
        log(replyEvent(item, "guard", { playedMs: playedMs(started) }));
        input.onPlaybackEnd?.({
          itemId: item.id,
          ...(item.replyId === undefined ? {} : { replyId: item.replyId }),
          reason: "guard",
        });
        playing = null;
        realPlaying = false;
        detector.setPlaying(false);
        player.stop();
        cues?.realAudioEnded();
        void playNext();
      }, ms);
    };
    armGuard(PLAYBACK_GUARD_MS);
    const clip =
      source.kind === "stream" && !whole && fromMs === 0 && player.playStream !== undefined
        ? player.playStream(first, source.next)
        : player.play(first, fromMs > 0 ? fromMs : undefined);
    const played = await clip.then(
      () => true,
      (error: unknown) => {
        playbackFailed("the reply", error);
        return false;
      },
    );
    timers.clearTimeout(guard as never);
    fetched.delete(item.id);
    if (played && playbackProblem && playing === started) {
      playbackProblem = false;
      input.onPlaybackProblem?.(null);
    }
    if (playing !== started) return;
    log(replyEvent(item, played ? "finished" : "error", { playedMs: playedMs(started) }));
    input.onPlaybackEnd?.({
      itemId: item.id,
      ...(item.replyId === undefined ? {} : { replyId: item.replyId }),
      reason: played ? "finished" : "error",
    });
    playing = null;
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
    if (playing !== null) {
      input.onSpeaking();
      prefetch();
    }
    void playNext();
    loadCue();
    if (!stopped) timer = timers.setTimeout(() => void poll(), input.pollMs ?? POLL_MS);
  };
  void poll();

  return {
    push: (chunk, reference) => {
      if (!stopped && !muted) detector.push(chunk, reference);
    },
    setEndSilenceMs: (ms) => {
      endSilenceMs = ms;
      detector.setEndSilenceMs(ms);
    },
    quietCues: () => cues?.cancel("muted"),
    setMuted: (next) => {
      if (muted === next) return null;
      muted = next;
      if (!muted) return null;
      if (!stopped) detector.endTurn();
      cues?.cancel("muted");
      return inFlight > 0 ? hearing.catch(() => undefined) : null;
    },
    endTurn: () => {
      if (!stopped) detector.endTurn();
      return hearing.catch(() => undefined);
    },
    skip: () => {
      if (stopped || (playing === null && !realPlaying)) return;
      const skippedItem = playing?.item ?? null;
      const skippedItemId = skippedItem?.id ?? null;
      const skippedReply = skippedItem?.replyId ?? null;
      if (playing !== null)
        log(replyEvent(playing.item, "skipped", { playedMs: playedMs(playing) }));
      playing = null;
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
        const kept: Array<LocalSpeechItem & { readonly fromMs?: number }> = [];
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
      if (playing !== null) {
        log(replyEvent(playing.item, "hung-up", { playedMs: playedMs(playing) }));
        input.onPlaybackEnd?.({
          itemId: playing.item.id,
          ...(playing.item.replyId === undefined ? {} : { replyId: playing.item.replyId }),
          reason: "stopped",
        });
      }
      stopped = true;
      if (timer !== undefined) timers.clearTimeout(timer as never);
      playing = null;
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

const round = (value: number) => Math.round(value * 10_000) / 10_000;

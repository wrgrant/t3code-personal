import { isTurnCueText, TURN_CUES, type TurnCueKind } from "@t3tools/shared/personal/voiceCall";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

import type { VoiceEngine, VoiceEngineEvent, VoiceEngineSession } from "./engine.ts";
import type { SpeakerVerifyResult } from "./voiceprint.ts";
import {
  DEFAULT_VOICE_BRAIN_PROVIDER,
  makeVoiceBrainBreaker,
  REACTION_GATE,
  reactTo,
  shouldReact,
  type VoiceBrain,
  type VoiceBrainBreaker,
} from "./voiceBrain.ts";

/**
 * The on-device engine, $0: the renderer detects each utterance and posts its 16 kHz PCM; the
 * speech service transcribes it (Parakeet). What the voice says is synthesized locally (the
 * Read aloud model, else Kokoro: `callVoice.ts`) when the renderer asks, and the renderer stops playback when William talks over it.
 */

export const LOCAL_VOICE_NAME = "local";

export interface LocalSpeechItem {
  readonly id: number;
  readonly text: string;
  /** How much faster to play it, pitch kept, for a model that can't speak at Read aloud's speed. */
  readonly rate?: number;
  /** The assistant message this item belongs to, so Skip drops only that reply. */
  readonly replyId?: string;
}

/** Part of an item's MP3, as it is synthesized. */
export interface LocalAudioPart {
  /** The bytes from the asked offset; empty when none came within the wait. */
  readonly mp3: Uint8Array;
  /** The offset to ask from next. */
  readonly next: number;
  /** The item is fully synthesized: no bytes after `next`. */
  readonly done: boolean;
}

/** What one heard utterance came to. */
export interface LocalHeard {
  /** The words heard; "" for echo or nothing. */
  readonly text: string;
  /** The words were the voice's own (or a turn cue's) echo. */
  readonly echo: boolean;
  /** A final turn went to the call (the client's "received" cue waits on this). */
  readonly turn: boolean;
  /**
   * For a piece of a turn still going: the turn's words so far as heard, fillers kept, so the
   * client can judge whether he has finished (dynamic end of turn).
   */
  readonly soFar?: string;
  /**
   * The agent's reply was slow, so the voice track filled the wait ("Got it, asking about the
   * build."): the reaction is in `speech`, so the client skips its canned "received" cue.
   */
  readonly reacted?: boolean;
  /** How much faster the client plays this call's voice, cues included; omitted at 1. */
  readonly rate?: number;
  /** True when local speaker verification rejected the utterance as another voice. */
  readonly ignoredSpeaker?: boolean;
}

export interface LocalVoiceSession extends VoiceEngineSession {
  /**
   * Transcribes one utterance and hands it to the call.
   * `continues`: a 30 s piece of a turn still going, held and joined to the turn's end.
   * `alsoSaid`: turn cues the client just played; only known cue phrases count as echo.
   */
  readonly hear: (
    pcm: Uint8Array,
    continues?: boolean,
    alsoSaid?: ReadonlyArray<string>,
  ) => Effect.Effect<LocalHeard, LocalVoiceError>;
  /** One turn cue's clip in the call's voice, rendered once and cached; null for no such cue. */
  readonly cue: (
    kind: TurnCueKind,
    index: number,
  ) => Effect.Effect<Uint8Array | null, LocalVoiceError>;
  /** What the voice has said after `after`, oldest first. */
  readonly speech: (after: number) => ReadonlyArray<LocalSpeechItem>;
  /** One item's audio as MP3, once it is fully synthesized; null for no such item, or one skipped. */
  readonly audio: (id: number) => Effect.Effect<Uint8Array | null, LocalVoiceError>;
  /**
   * One item's MP3 from byte `from` as it is synthesized, waiting up to `AUDIO_PART_WAIT` for new
   * bytes; null for no such item, or one skipped. The client plays it as it comes.
   */
  readonly audioPart: (
    id: number,
    from: number,
  ) => Effect.Effect<LocalAudioPart | null, LocalVoiceError>;
}

export interface LocalVoiceError {
  readonly message: string;
}

/** One call's voice, chosen at call start. */
export interface LocalCallVoice {
  /** The model and voice speaking now; cue clips are cached under it. */
  readonly key: () => string;
  /** The whole MP3; `onBytes` gets each part as it is synthesized. */
  readonly synthesize: (
    text: string,
    onBytes?: (bytes: Uint8Array) => void,
  ) => Effect.Effect<Uint8Array, LocalVoiceError>;
  /** Why the call isn't speaking with the chosen voice, for the call bar; null when it is. */
  readonly notice: () => string | null;
  /** How much faster the client plays this voice (Read aloud's speed, when the model ignores it). */
  readonly playbackRate?: () => number;
}

export interface LocalEngineDeps {
  /** The words as heard, fillers ("um") kept: they tell whether he has finished a thought. */
  readonly transcribe: (pcm: Uint8Array) => Effect.Effect<string, LocalVoiceError>;
  /** The words as sent to the thread, fillers removed; omitted, sent as heard. */
  readonly clean?: (text: string) => string;
  /** One voice for every call; `voice` replaces it. */
  readonly synthesize?: LocalCallVoice["synthesize"];
  /** Each call's voice, read at call start; null when no local voice is installed. */
  readonly voice?: Effect.Effect<LocalCallVoice | null>;
  /** Why nothing can be synthesized (no voice installed), checked at call start; null when fine. */
  readonly synthesisProblem?: Effect.Effect<string | null>;
  /**
   * The call's voice track (`voiceBrain.ts`), started at call start; null when it is off. Each
   * turn still goes to the thread verbatim; a reaction only fills a wait for the agent's reply.
   */
  readonly brain?: Effect.Effect<VoiceBrain | null>;
  /** Circuit breaker for rate-limited voice brain providers; defaults to one per engine. */
  readonly brainBreaker?: VoiceBrainBreaker;
  /** Whether voice reactions are enabled (the brain may also run for spoken summaries alone). */
  readonly reactionsEnabled?: Effect.Effect<boolean>;
  /**
   * Optional local speaker verification: when active and an utterance scores below threshold, the
   * turn is dropped silently with a call-transcript notice without waking the agent.
   */
  readonly verifySpeaker?: (pcm: Uint8Array) => Effect.Effect<SpeakerVerifyResult>;
}

/** The broker's spoken confirmation for a sent message; a reaction already said the turn landed. */
export const SENT_CONFIRMATION = "Sent to the agent.";

/** Spoken items kept for the renderer to fetch; older ones are long played or skipped. */
const KEEP_ITEMS = 20;
/** How long a request for an item's next audio waits for new bytes before answering empty. */
export const AUDIO_PART_WAIT = Duration.millis(2_000);

/** One item's audio, synthesized as soon as the item is said, in order. */
interface ItemAudio {
  readonly text: string;
  readonly replyId: string | null;
  readonly parts: Array<Uint8Array>;
  size: number;
  /** Fully synthesized (`mp3`), failed (`error`) or skipped (neither). */
  done: boolean;
  mp3: Uint8Array | null;
  error: LocalVoiceError | null;
  /** Woken on each new part and at the end. */
  changed: Deferred.Deferred<void>;
}

const joinParts = (parts: ReadonlyArray<Uint8Array>, size: number, from = 0) => {
  const bytes = new Uint8Array(Math.max(0, size - from));
  let offset = 0;
  let at = 0;
  for (const part of parts) {
    const start = Math.max(0, from - at);
    if (start < part.byteLength) {
      bytes.set(part.subarray(start), offset);
      offset += part.byteLength - start;
    }
    at += part.byteLength;
  }
  return bytes;
};
/** An utterance this much made of the voice's recent words is its own echo from the speakers. */
const ECHO_OVERLAP = 0.7;
const ECHO_WINDOW_ITEMS = 3;

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((word) => word !== "");

/** Whether `heard` is mostly words the voice just said, as when the mic picks up the speakers. */
export function isEcho(heard: string, recent: ReadonlyArray<string>): boolean {
  const heardWords = words(heard);
  if (heardWords.length < 2) return false;
  const said = new Set(recent.flatMap(words));
  const overlap = heardWords.filter((word) => said.has(word)).length;
  return overlap / heardWords.length >= ECHO_OVERLAP;
}

/**
 * Joins a piece of a turn to the words before it. A piece cut at a pause is transcribed as if it
 * began a sentence; when the words before it didn't end one, its capital goes ("I want you to make").
 */
export function joinPiece(held: string, piece: string): string {
  if (held === "") return piece;
  const continues = !/[.!?]$/.test(held) && /^[A-Z][a-z]/.test(piece);
  return `${held} ${continues ? `${piece[0]!.toLowerCase()}${piece.slice(1)}` : piece}`.trim();
}

export function makeLocalEngine(deps: LocalEngineDeps) {
  const sessions = new Map<string, LocalVoiceSession>();
  const brainBreaker = deps.brainBreaker ?? makeVoiceBrainBreaker();
  // Turn cue clips by voice and phrase, rendered once per server run and shared by every call.
  const cueClips = new Map<string, Uint8Array>();
  let started = 0;
  const engine: VoiceEngine = {
    name: LOCAL_VOICE_NAME,
    needsApiKey: false,
    endpointsItself: true,
    start: Effect.fn("LocalVoice.start")(function* () {
      const now = yield* Clock.currentTimeMillis;
      const id = `local-${now}-${++started}`;
      /** Why the voice can't speak, shown on the call bar; logged once per call. */
      let problem = deps.synthesisProblem === undefined ? null : yield* deps.synthesisProblem;
      let logged = false;
      const logProblem = (message: string) =>
        Effect.suspend(() => {
          problem = message;
          if (logged) return Effect.void;
          logged = true;
          return Effect.logWarning("Local voice can't speak", { callId: id, message });
        });
      if (problem !== null) yield* logProblem(problem);
      const callVoice: LocalCallVoice = (deps.voice === undefined ? null : yield* deps.voice) ?? {
        key: () => "",
        synthesize:
          deps.synthesize ??
          (() => Effect.fail({ message: problem ?? "No local voice is installed." })),
        notice: () => null,
      };
      const brain = deps.brain === undefined ? null : yield* deps.brain;
      const reactionsEnabled =
        deps.reactionsEnabled === undefined ? true : yield* deps.reactionsEnabled;
      /**
       * What the broker says about a turn inside its reaction gate, held so a reaction can go
       * first. Any line but the confirmation is the agent's reply, which opens the gate at once
       * (`replied`); a spoken reaction already said "Sent to the agent.", so that line is dropped.
       */
      const heldForReaction = new Map<
        string,
        { readonly lines: Array<string>; readonly replied: Deferred.Deferred<void> }
      >();
      /** Turns a reaction acknowledged, for a confirmation the broker sends later (a held turn). */
      const reactedTo = new Set<string>();
      /** Haiku is still answering an earlier turn: its next turn would queue behind it, so skip. */
      let brainBusy = false;
      let onEvent: ((event: VoiceEngineEvent, eventId: string | undefined) => void) | null = null;
      let items: Array<LocalSpeechItem> = [];
      let nextItem = 0;
      let utterances = 0;
      // The pieces of a long turn heard so far, sent as one turn when it ends; `heldRaw` as heard.
      let held = "";
      let heldRaw = "";
      const clean = deps.clean ?? ((text: string) => text);
      const audio = new Map<number, ItemAudio>();
      /** Items waiting to be synthesized, in the order they were said. */
      const toSynthesize = yield* Queue.make<number, Cause.Done>();
      const changed = (state: ItemAudio) => {
        const waking = state.changed;
        state.changed = Deferred.makeUnsafe<void>();
        Deferred.doneUnsafe(waking, Effect.void);
      };
      const finish = (state: ItemAudio, result: { mp3?: Uint8Array; error?: LocalVoiceError }) => {
        if (state.done) return;
        state.done = true;
        state.mp3 = result.mp3 ?? null;
        state.error = result.error ?? null;
        changed(state);
      };
      // One item at a time, as soon as it is said: the next sentence is ready while this one plays.
      yield* Queue.take(toSynthesize).pipe(
        Effect.flatMap((itemId) => {
          const state = audio.get(itemId);
          if (state === undefined || state.done) return Effect.void;
          return callVoice
            .synthesize(state.text, (bytes) => {
              if (state.done || bytes.byteLength === 0) return;
              state.parts.push(bytes);
              state.size += bytes.byteLength;
              changed(state);
            })
            .pipe(
              Effect.tap((mp3) =>
                Effect.sync(() => {
                  problem = null;
                  finish(state, { mp3 });
                }),
              ),
              Effect.catch((error) =>
                Effect.sync(() => finish(state, { error })).pipe(
                  Effect.andThen(logProblem(error.message)),
                ),
              ),
            );
        }),
        Effect.forever,
        Effect.ignoreCause,
        Effect.forkDetach,
      );
      const skippedReplyIds = new Set<string>();
      /** Skips every item not yet synthesized: a new turn makes what was queued stale. */
      const skipQueued = () => {
        for (const state of audio.values()) if (state.parts.length === 0) finish(state, {});
      };
      /** Skips the playing/queued items of one reply (or one standalone item) without barge-in. */
      const skipReply = (itemId?: number, replyId?: string | null) => {
        const targetReply =
          replyId ?? (itemId !== undefined ? (audio.get(itemId)?.replyId ?? null) : null);
        if (targetReply !== null) {
          skippedReplyIds.add(targetReply);
          for (const state of audio.values()) if (state.replyId === targetReply) finish(state, {});
          return;
        }
        if (itemId !== undefined) {
          const state = audio.get(itemId);
          if (state !== undefined) finish(state, {});
        }
      };
      const say = (text: string, delegationId: string | null = null, replyId?: string) => {
        const trimmed = text.trim();
        if (trimmed === "") return;
        if (replyId !== undefined && skippedReplyIds.has(replyId)) return;
        if (trimmed === SENT_CONFIRMATION && delegationId !== null && reactedTo.has(delegationId))
          return;
        const gate = delegationId === null ? undefined : heldForReaction.get(delegationId);
        if (gate !== undefined) {
          gate.lines.push(trimmed);
          if (trimmed !== SENT_CONFIRMATION) Deferred.doneUnsafe(gate.replied, Effect.void);
          return;
        }
        const rate = callVoice.playbackRate?.() ?? 1;
        const item: LocalSpeechItem = {
          id: ++nextItem,
          text: trimmed,
          ...(rate === 1 ? {} : { rate }),
          ...(replyId === undefined ? {} : { replyId }),
        };
        items = [...items, item].slice(-KEEP_ITEMS);
        audio.set(item.id, {
          text: trimmed,
          replyId: replyId ?? null,
          parts: [],
          size: 0,
          done: false,
          mp3: null,
          error: null,
          changed: Deferred.makeUnsafe<void>(),
        });
        for (const key of audio.keys()) if (key <= item.id - KEEP_ITEMS) audio.delete(key);
        Queue.offerUnsafe(toSynthesize, item.id);
        onEvent?.({ type: "output-transcript", delta: ` ${trimmed}` }, undefined);
      };
      const session: LocalVoiceSession = {
        id,
        sdpAnswer: "",
        brain,
        attach: (handler) =>
          Effect.sync(() => {
            onEvent = handler;
          }),
        say: (text, delegationId, _exact, replyId) => say(text, delegationId, replyId),
        skip: skipReply,
        // The local voice says only what it is given, so it needs no steering.
        instruct: () => undefined,
        problem: () => problem ?? callVoice.notice(),
        close: () => {
          brain?.close();
          Queue.endUnsafe(toSynthesize);
          onEvent = null;
          sessions.delete(id);
        },
        hear: Effect.fn("LocalVoice.hear")(
          function* (pcm: Uint8Array, continues = false, alsoSaid: ReadonlyArray<string> = []) {
            if (pcm.byteLength > 0 && deps.verifySpeaker !== undefined) {
              const verified = yield* deps.verifySpeaker(pcm).pipe(
                Effect.catchCause((cause) =>
                  Effect.succeed<SpeakerVerifyResult>({
                    outcome: "unavailable",
                    reason: Cause.pretty(cause),
                  }),
                ),
              );
              if (verified.outcome === "other-speaker") {
                yield* Effect.logInfo("Voice speaker lock", {
                  callId: id,
                  outcome: "other-speaker",
                  score: verified.score,
                  threshold: verified.threshold,
                });
                onEvent?.({ type: "notice", text: "Ignored another voice" }, undefined);
                return {
                  text: "",
                  echo: false,
                  turn: false,
                  ignoredSpeaker: true,
                } satisfies LocalHeard;
              }
              if (verified.outcome === "unavailable") {
                yield* Effect.logWarning("Voice speaker lock unavailable; failing open", {
                  callId: id,
                  reason: verified.reason,
                });
              }
            }
            // A turn's end after a judged pause is only silence: nothing to transcribe.
            const text = pcm.byteLength === 0 ? "" : yield* deps.transcribe(pcm);
            const raw = text.trim();
            const recent = [
              ...items.slice(-ECHO_WINDOW_ITEMS).map((item) => item.text),
              ...alsoSaid.filter(isTurnCueText),
            ];
            const echo = raw !== "" && isEcho(raw, recent);
            const said = echo ? "" : raw;
            const heard = clean(said).trim();
            if (heard !== "")
              onEvent?.(
                { type: "input-transcript", delta: ` ${heard}`, startMs: 0, endMs: 0 },
                undefined,
              );
            if (continues) {
              held = joinPiece(held, heard);
              heldRaw = `${heldRaw} ${said}`.trim();
              return {
                text: heard,
                echo,
                turn: false,
                soFar: heldRaw,
              } satisfies LocalHeard;
            }
            const turn = joinPiece(held, heard).trim();
            held = "";
            heldRaw = "";
            if (turn === "") return { text: heard, echo, turn: false } satisfies LocalHeard;
            // What the voice had queued answered less than he has now said (the client drops it too).
            skipQueued();
            // His words go to the thread first and verbatim; the reaction only follows them.
            const delegationId = `utt-${++utterances}`;
            onEvent?.({ type: "delegation", id: delegationId, offsetMs: 0, text: turn }, undefined);
            const done: LocalHeard = { text: heard, echo, turn: true };
            if (brain === null || !reactionsEnabled || !shouldReact(turn)) return done;
            const startedAt = yield* Clock.currentTimeMillis;
            const hasHealthy =
              brain.hasHealthyProvider !== undefined
                ? brain.hasHealthyProvider(startedAt)
                : !brainBreaker.isOpen(brain.provider ?? DEFAULT_VOICE_BRAIN_PROVIDER, startedAt);
            if (!hasHealthy) return done;
            if (brainBusy) {
              yield* Effect.logInfo("Voice reaction", {
                callId: id,
                delegationId,
                outcome: "skipped-busy",
              });
              return done;
            }
            const gate = { lines: [] as Array<string>, replied: Deferred.makeUnsafe<void>() };
            heldForReaction.set(delegationId, gate);
            // The broker's held lines, after the reaction or instead of it; `say` drops a repeat confirmation.
            const release = () => {
              if (heldForReaction.get(delegationId) !== gate) return;
              heldForReaction.delete(delegationId);
              for (const line of gate.lines) say(line, delegationId);
            };
            return yield* Effect.gen(function* () {
              // Haiku starts now, beside the agent; it stays busy until it answers, gate or not.
              const reaction = Deferred.makeUnsafe<string | null>();
              const reactionDropped = Deferred.makeUnsafe<void>();
              let reactionMs: number | null = null;
              brainBusy = true;
              yield* reactTo(brain, turn, brainBreaker).pipe(
                Effect.flatMap((reactionText) =>
                  Effect.gen(function* () {
                    reactionMs = (yield* Clock.currentTimeMillis) - startedAt;
                    Deferred.doneUnsafe(reaction, Effect.succeed(reactionText));
                    if (reactionText === null) Deferred.doneUnsafe(reactionDropped, Effect.void);
                  }),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    brainBusy = false;
                  }),
                ),
                Effect.forkDetach,
              );
              // The agent's reply or a dropped/rate-limited reaction opens the gate early; otherwise it shuts at REACTION_GATE.
              const waitOutcome = yield* Effect.raceFirst(
                Deferred.await(gate.replied).pipe(Effect.as("reply" as const)),
                Deferred.await(reactionDropped).pipe(Effect.as("dropped" as const)),
              ).pipe(
                Effect.timeoutOrElse({
                  duration: REACTION_GATE,
                  orElse: () => Effect.succeed("timeout" as const),
                }),
              );
              const replyFirst = waitOutcome === "reply";
              const ready = Deferred.isDoneUnsafe(reaction)
                ? yield* Deferred.await(reaction)
                : null;
              const spoken = !replyFirst && ready !== null && onEvent !== null;
              yield* Effect.logInfo("Voice reaction", {
                callId: id,
                delegationId,
                gateMs: (yield* Clock.currentTimeMillis) - startedAt,
                reactionMs,
                outcome: replyFirst
                  ? "reply-first"
                  : spoken
                    ? "spoken"
                    : reactionMs === null
                      ? "not-ready"
                      : "dropped",
              });
              if (!spoken) {
                release();
                return done;
              }
              say(ready);
              reactedTo.add(delegationId);
              release();
              return { ...done, reacted: true };
            }).pipe(Effect.onInterrupt(() => Effect.sync(() => release())));
          },
          // The client plays cues at the call's rate too, so it learns it from every answer.
          Effect.map((result): LocalHeard => {
            const rate = callVoice.playbackRate?.() ?? 1;
            return rate === 1 ? result : { ...result, rate };
          }),
        ),
        cue: Effect.fn("LocalVoice.cue")(function* (kind: TurnCueKind, index: number) {
          const text = TURN_CUES[kind]?.[index];
          if (text === undefined) return null;
          const key = `${callVoice.key()}\n${text}`;
          const cached = cueClips.get(key);
          if (cached !== undefined) return cached;
          const mp3 = yield* callVoice.synthesize(text);
          cueClips.set(key, mp3);
          return mp3;
        }),
        speech: (after) => items.filter((item) => item.id > after),
        audio: Effect.fn("LocalVoice.audio")(function* (itemId: number) {
          const state = audio.get(itemId);
          if (state === undefined) return null;
          while (!state.done) yield* Deferred.await(state.changed);
          if (state.error !== null) return yield* Effect.fail(state.error);
          return state.mp3;
        }),
        audioPart: Effect.fn("LocalVoice.audioPart")(function* (itemId: number, from: number) {
          const state = audio.get(itemId);
          if (state === undefined) return null;
          if (!state.done && state.size <= from)
            yield* Deferred.await(state.changed).pipe(
              Effect.timeoutOrElse({ duration: AUDIO_PART_WAIT, orElse: () => Effect.void }),
            );
          if (state.error !== null && state.size <= from) return yield* Effect.fail(state.error);
          if (state.done && state.mp3 === null && state.error === null) return null;
          return {
            mp3: joinParts(state.parts, state.size, from),
            next: Math.max(from, state.size),
            done: state.done,
          };
        }),
      };
      sessions.set(id, session);
      return session;
    }),
  };
  return { engine, session: (callId: string) => sessions.get(callId) };
}

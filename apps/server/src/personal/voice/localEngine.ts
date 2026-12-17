import { isTurnCueText, TURN_CUES, type TurnCueKind } from "@t3tools/shared/personal/voiceCall";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { VoiceEngine, VoiceEngineEvent, VoiceEngineSession } from "./engine.ts";
import { reactWithin, shouldReact, type VoiceBrain } from "./voiceBrain.ts";

/**
 * The on-device engine, $0: the renderer detects each utterance and posts its 16 kHz PCM; the
 * speech service transcribes it (Parakeet). What the voice says is synthesized locally (the
 * Read aloud model, else Kokoro: `callVoice.ts`) when the renderer asks, and the renderer stops playback when William talks over it.
 */

export const LOCAL_VOICE_NAME = "local";

export interface LocalSpeechItem {
  readonly id: number;
  readonly text: string;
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
   * The voice track reacted to the turn ("Got it, asking about the build."): the reaction is in
   * `speech`, so the client skips its canned "received" cue.
   */
  readonly reacted?: boolean;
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
  /** One item's audio as MP3. */
  readonly audio: (id: number) => Effect.Effect<Uint8Array | null, LocalVoiceError>;
}

export interface LocalVoiceError {
  readonly message: string;
}

/** One call's voice, chosen at call start. */
export interface LocalCallVoice {
  /** The model and voice speaking now; cue clips are cached under it. */
  readonly key: () => string;
  readonly synthesize: (text: string) => Effect.Effect<Uint8Array, LocalVoiceError>;
  /** Why the call isn't speaking with the chosen voice, for the call bar; null when it is. */
  readonly notice: () => string | null;
}

export interface LocalEngineDeps {
  /** The words as heard, fillers ("um") kept: they tell whether he has finished a thought. */
  readonly transcribe: (pcm: Uint8Array) => Effect.Effect<string, LocalVoiceError>;
  /** The words as sent to the thread, fillers removed; omitted, sent as heard. */
  readonly clean?: (text: string) => string;
  /** One voice for every call; `voice` replaces it. */
  readonly synthesize?: (text: string) => Effect.Effect<Uint8Array, LocalVoiceError>;
  /** Each call's voice, read at call start; null when no local voice is installed. */
  readonly voice?: Effect.Effect<LocalCallVoice | null>;
  /** Why nothing can be synthesized (no voice installed), checked at call start; null when fine. */
  readonly synthesisProblem?: Effect.Effect<string | null>;
  /**
   * The call's voice track (`voiceBrain.ts`), started at call start; null when it is off. Each
   * turn still goes to the thread verbatim; a reaction only adds a short spoken acknowledgement.
   */
  readonly brain?: Effect.Effect<VoiceBrain | null>;
}

/** The broker's spoken confirmation for a sent message; a reaction already said the turn landed. */
export const SENT_CONFIRMATION = "Sent to the agent.";

/** Spoken items kept for the renderer to fetch; older ones are long played or skipped. */
const KEEP_ITEMS = 20;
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
      /**
       * What the broker says about a turn while its reaction is coming, held so the reaction goes
       * first; a spoken reaction already said "Sent to the agent.", so that line is then dropped.
       */
      const heldForReaction = new Map<string, Array<string>>();
      /** Turns a reaction acknowledged, for a confirmation the broker sends later (a held turn). */
      const reactedTo = new Set<string>();
      let onEvent: ((event: VoiceEngineEvent, eventId: string | undefined) => void) | null = null;
      let items: Array<LocalSpeechItem> = [];
      let nextItem = 0;
      let utterances = 0;
      // The pieces of a long turn heard so far, sent as one turn when it ends; `heldRaw` as heard.
      let held = "";
      let heldRaw = "";
      const clean = deps.clean ?? ((text: string) => text);
      const audio = new Map<number, Uint8Array>();
      const say = (text: string, delegationId: string | null = null) => {
        const trimmed = text.trim();
        if (trimmed === "") return;
        if (trimmed === SENT_CONFIRMATION && delegationId !== null && reactedTo.has(delegationId))
          return;
        const held = delegationId === null ? undefined : heldForReaction.get(delegationId);
        if (held !== undefined) {
          held.push(trimmed);
          return;
        }
        const item = { id: ++nextItem, text: trimmed };
        items = [...items, item].slice(-KEEP_ITEMS);
        onEvent?.({ type: "output-transcript", delta: ` ${trimmed}` }, undefined);
      };
      const session: LocalVoiceSession = {
        id,
        sdpAnswer: "",
        attach: (handler) =>
          Effect.sync(() => {
            onEvent = handler;
          }),
        say,
        // The local voice says only what it is given, so it needs no steering.
        instruct: () => undefined,
        problem: () => problem ?? callVoice.notice(),
        close: () => {
          brain?.close();
          onEvent = null;
          sessions.delete(id);
        },
        hear: (pcm, continues = false, alsoSaid = []) =>
          // A turn's end after a judged pause is only silence: nothing to transcribe.
          (pcm.byteLength === 0 ? Effect.succeed("") : deps.transcribe(pcm)).pipe(
            Effect.flatMap((text) => {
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
                return Effect.succeed<LocalHeard>({
                  text: heard,
                  echo,
                  turn: false,
                  soFar: heldRaw,
                });
              }
              const turn = joinPiece(held, heard).trim();
              held = "";
              heldRaw = "";
              if (turn === "")
                return Effect.succeed<LocalHeard>({ text: heard, echo, turn: false });
              // His words go to the thread first and verbatim; the reaction only follows them.
              const delegationId = `utt-${++utterances}`;
              onEvent?.(
                { type: "delegation", id: delegationId, offsetMs: 0, text: turn },
                undefined,
              );
              const done: LocalHeard = { text: heard, echo, turn: true };
              if (brain === null || !shouldReact(turn)) return Effect.succeed(done);
              heldForReaction.set(delegationId, []);
              // After the reaction (or none), the broker's held lines; `say` drops a repeat confirmation.
              const release = () => {
                const lines = heldForReaction.get(delegationId) ?? [];
                heldForReaction.delete(delegationId);
                for (const line of lines) say(line, delegationId);
              };
              return Effect.gen(function* () {
                const startedAt = yield* Clock.currentTimeMillis;
                const reaction = yield* reactWithin(brain, turn);
                const reactionMs = (yield* Clock.currentTimeMillis) - startedAt;
                yield* Effect.logInfo("Voice reaction", {
                  callId: id,
                  delegationId,
                  reactionMs,
                  spoken: reaction !== null,
                });
                if (reaction === null || onEvent === null) {
                  release();
                  return done;
                }
                say(reaction);
                reactedTo.add(delegationId);
                release();
                return { ...done, reacted: true };
              }).pipe(Effect.onInterrupt(() => Effect.sync(() => release())));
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
        audio: (itemId) => {
          const item = items.find((entry) => entry.id === itemId);
          if (item === undefined) return Effect.succeed(null);
          const cached = audio.get(itemId);
          if (cached !== undefined) return Effect.succeed(cached);
          return callVoice.synthesize(item.text).pipe(
            Effect.tap((mp3) =>
              Effect.sync(() => {
                problem = null;
                audio.set(itemId, mp3);
                for (const key of audio.keys()) if (key <= itemId - KEEP_ITEMS) audio.delete(key);
              }),
            ),
            Effect.tapError((error) => logProblem(error.message)),
          );
        },
      };
      sessions.set(id, session);
      return session;
    }),
  };
  return { engine, session: (callId: string) => sessions.get(callId) };
}

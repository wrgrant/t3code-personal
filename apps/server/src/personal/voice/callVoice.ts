import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type { LocalCallVoice, LocalVoiceError } from "./localEngine.ts";

/**
 * Which local model a call speaks with: the one chosen under Settings › Voice › Read aloud (sent
 * to the server's voice settings by the desktop), with Kokoro standing by. When the chosen model
 * isn't installed, fails or is too slow to start, the call speaks with Kokoro and says so on the
 * call bar.
 */

export const KOKORO_MODEL = "kokoro-82m";
export const KOKORO_VOICE = "af_heart";
/** The chosen model's first reply may take this long, loading included, before Kokoro takes over. */
export const CALL_VOICE_START_TIMEOUT = Duration.seconds(10);
const SLOW = "call-voice-start-timeout";

export interface InstalledVoiceModel {
  readonly id: string;
  readonly name: string;
  readonly voices: ReadonlyArray<string>;
  /** The model synthesizes at a given speed (Kokoro); otherwise the client plays it faster. */
  readonly speedApplied?: boolean;
}

export interface CallVoicePick {
  readonly model: string;
  readonly name: string;
  readonly voice: string;
}

export interface CallVoicePlan {
  /** What the call speaks with first; null when no local voice is installed. */
  readonly chosen: CallVoicePick | null;
  /** Kokoro, standing by when the chosen model is another one. */
  readonly fallback: CallVoicePick | null;
  /** Why the call isn't speaking with the chosen model, from the start. */
  readonly notice: string | null;
}

const pick = (model: InstalledVoiceModel, voice: string, preferred = ""): CallVoicePick => ({
  model: model.id,
  name: model.name,
  voice: model.voices.includes(voice)
    ? voice
    : model.voices.includes(preferred)
      ? preferred
      : (model.voices[0] ?? ""),
});

/** Plans a call's voice from the installed models and the model and voice chosen in Settings. */
export function planCallVoice(
  installed: ReadonlyArray<InstalledVoiceModel>,
  wanted: { readonly model: string; readonly voice: string },
): CallVoicePlan {
  const kokoro = installed.find((model) => model.id === KOKORO_MODEL);
  const standIn = kokoro ?? installed[0];
  const standInPick = (voice: string) =>
    standIn === undefined ? null : pick(standIn, voice, KOKORO_VOICE);
  if (wanted.model === "" || wanted.model === KOKORO_MODEL)
    return { chosen: standInPick(wanted.voice), fallback: null, notice: null };
  const chosen = installed.find((model) => model.id === wanted.model);
  if (chosen === undefined) {
    const fallback = standInPick("");
    return {
      chosen: fallback,
      fallback: null,
      notice:
        fallback === null
          ? null
          : `${wanted.model} isn't installed; speaking with ${fallback.name}.`,
    };
  }
  return {
    chosen: pick(chosen, wanted.voice),
    fallback: kokoro === undefined ? null : pick(kokoro, "", KOKORO_VOICE),
    notice: null,
  };
}

/**
 * One call's voice. Until the chosen model's first reply arrives, a failure or a start slower than
 * `startTimeout` moves the call to the fallback for the rest of the call, with a notice.
 */
export function makeCallVoice(options: {
  readonly plan: CallVoicePlan;
  /** The whole MP3; `onBytes` gets each part as it is synthesized. */
  readonly synthesize: (
    voice: CallVoicePick,
    text: string,
    onBytes?: (bytes: Uint8Array) => void,
  ) => Effect.Effect<Uint8Array, LocalVoiceError>;
  readonly startTimeout?: Duration.Input;
  /** Read aloud's speed; 1 when omitted. */
  readonly speed?: number;
  /** Whether a model synthesizes at `speed` itself; omitted, every model does. */
  readonly speedApplied?: (model: string) => boolean;
}): LocalCallVoice | null {
  const { plan, synthesize } = options;
  const speed = options.speed ?? 1;
  const applies = (pick: CallVoicePick) => options.speedApplied?.(pick.model) ?? true;
  if (plan.chosen === null) return null;
  const startTimeout = options.startTimeout ?? CALL_VOICE_START_TIMEOUT;
  let current: CallVoicePick = plan.chosen;
  let notice = plan.notice;
  let started = false;
  const fallBack = (
    fallback: CallVoicePick,
    from: CallVoicePick,
    why: string,
    text: string,
    onBytes: ((bytes: Uint8Array) => void) | undefined,
  ) =>
    Effect.suspend(() => {
      if (current === from) {
        current = fallback;
        notice = `${from.name} ${why}; speaking with ${fallback.name}.`;
      }
      return Effect.logWarning("Call voice fell back", { from: from.model, why }).pipe(
        Effect.andThen(synthesize(current, text, onBytes)),
      );
    });
  return {
    // Cue clips are cached per voice, and per speed for a model that bakes the speed in.
    key: () =>
      `${current.model}:${current.voice}${applies(current) && speed !== 1 ? `@${speed}` : ""}`,
    playbackRate: () => (applies(current) ? 1 : speed),
    notice: () => notice,
    synthesize: (text, onBytes) =>
      Effect.suspend(() => {
        const voice = current;
        const fallback = plan.fallback;
        if (started || fallback === null || voice !== plan.chosen)
          return synthesize(voice, text, onBytes);
        // Nothing reaches the client until the chosen voice has spoken once, so a fallback
        // never follows the start of a clip in another voice.
        const held: Array<Uint8Array> = [];
        return synthesize(voice, text, (bytes) => held.push(bytes)).pipe(
          Effect.timeoutOrElse({
            duration: startTimeout,
            orElse: () => Effect.fail({ message: SLOW }),
          }),
          Effect.matchEffect({
            onSuccess: (mp3) =>
              Effect.sync(() => {
                if (current === voice) started = true;
                for (const bytes of held) onBytes?.(bytes);
                return mp3;
              }),
            onFailure: (error) =>
              fallBack(
                fallback,
                voice,
                error.message === SLOW ? "was too slow to start" : "couldn't speak",
                text,
                onBytes,
              ),
          }),
        );
      }),
  };
}

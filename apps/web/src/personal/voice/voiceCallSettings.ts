import {
  DEFAULT_MIC_MODE,
  DEFAULT_PAUSE_MS,
  PAUSE_CHOICES_MS,
  VOICE_CALL_ENGINES,
  VOICE_MIC_MODES,
  type VoiceCallEngine,
  type VoiceMicMode,
} from "@t3tools/shared/personal/voiceCall";
import {
  DEFAULT_WAITING_FEEDBACK,
  resolveWaitingFeedback,
  SPEAKER_LOCK_SENSITIVITIES,
  WAITING_FEEDBACK_MODES,
  waitingFeedbackToFlags,
  type SpeakerLockSensitivity,
  type WaitingFeedbackMode,
} from "@t3tools/shared/personal/voiceSettings";
import type { ReadAloudSettings } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

/**
 * Which voice layer a call uses, in the order Settings › Personal offers them: the Codex
 * subscription (no key), fully local, then the OpenAI API key. Kept on the fork server and shared
 * with the phone (`VoiceSettingsSync`); this window's copy stands in when the server lacks the route.
 */
export {
  DEFAULT_MIC_MODE,
  DEFAULT_WAITING_FEEDBACK,
  SPEAKER_LOCK_SENSITIVITIES,
  VOICE_CALL_ENGINES,
  VOICE_MIC_MODES,
  WAITING_FEEDBACK_MODES,
  type SpeakerLockSensitivity,
  type VoiceCallEngine,
  type VoiceMicMode,
  type WaitingFeedbackMode,
};

/** How long a silence ends William's turn: the choices Settings offers, and the default. */
export const END_OF_TURN_CHOICES_MS = PAUSE_CHOICES_MS;
export const DEFAULT_END_OF_TURN_MS = DEFAULT_PAUSE_MS;
/** Dynamic end of turn: finished sentences go sooner than the pause. On by default. */
export const DEFAULT_DYNAMIC_TURN = true;
/** Fast answers: spoken turns run at low effort and answer first. Opt-in. */
export const DEFAULT_FAST_ANSWERS = false;
/** Keep call audio for tuning the turn judge (the voice turn lab). On by default. */
export const DEFAULT_KEEP_CALL_AUDIO = true;
/** Summarize long replies: speak a short summary of long or code-heavy replies. On by default. */
export const DEFAULT_SUMMARIZE_LONG_REPLIES = true;
/** Local voiceprint lock: only listen to enrolled speaker on local calls. Off until enrolled. */
export const DEFAULT_SPEAKER_LOCK = false;
/** Sensitivity preset for local voiceprint lock. */
export const DEFAULT_SPEAKER_LOCK_SENSITIVITY: SpeakerLockSensitivity = "balanced";

export interface VoiceCallSettings {
  readonly engine: VoiceCallEngine;
  /** How the mic behaves on a call: open mic or push-to-talk; older saved settings lack it. */
  readonly micMode?: VoiceMicMode;
  /** Silence that ends his turn, for every engine; older saved settings lack it. */
  readonly endOfTurnMs?: number;
  /** Waiting feedback mode on a local call (`"off" | "cues" | "reactions"`); older saved settings migrate from `turnCues`/`voiceReactions`. */
  readonly waitingFeedback?: WaitingFeedbackMode;
  /** Derived from `waitingFeedback === "cues"` for backwards compatibility. */
  readonly turnCues?: boolean;
  /** The words judge the wait: short answers sooner than the pause, trailing thoughts longer; older settings lack it. */
  readonly dynamicTurn?: boolean;
  /** Spoken turns run at low effort and answer first; older saved settings lack it. */
  readonly fastAnswers?: boolean;
  /** His mic audio is kept on the server for the voice turn lab; older saved settings lack it. */
  readonly keepCallAudio?: boolean;
  /** Derived from `waitingFeedback === "reactions"` for backwards compatibility. */
  readonly voiceReactions?: boolean;
  /** Long or code-heavy replies are spoken as a short summary; older saved settings lack it. */
  readonly summarizeLongReplies?: boolean;
  /** Local voice calls only listen to William's enrolled voiceprint; older saved settings lack it. */
  readonly speakerLock?: boolean;
  /** Sensitivity preset for local voiceprint lock; older saved settings lack it. */
  readonly speakerLockSensitivity?: SpeakerLockSensitivity;
}

/** Reads the effective waiting feedback mode, migrating legacy `turnCues`/`voiceReactions` if needed. */
export function selectWaitingFeedback(settings: VoiceCallSettings): WaitingFeedbackMode {
  return resolveWaitingFeedback(settings);
}

/** Updates waiting feedback mode and keeps derived legacy booleans in sync. */
export function setWaitingFeedback(mode: WaitingFeedbackMode): void {
  useVoiceCallSettings.setState({
    waitingFeedback: mode,
    ...waitingFeedbackToFlags(mode),
  });
}

export const useVoiceCallSettings = create<VoiceCallSettings>()(
  persist(
    (): VoiceCallSettings => ({
      engine: "codex",
      micMode: DEFAULT_MIC_MODE,
      endOfTurnMs: DEFAULT_END_OF_TURN_MS,
      waitingFeedback: DEFAULT_WAITING_FEEDBACK,
      ...waitingFeedbackToFlags(DEFAULT_WAITING_FEEDBACK),
      dynamicTurn: DEFAULT_DYNAMIC_TURN,
      fastAnswers: DEFAULT_FAST_ANSWERS,
      keepCallAudio: DEFAULT_KEEP_CALL_AUDIO,
      summarizeLongReplies: DEFAULT_SUMMARIZE_LONG_REPLIES,
      speakerLock: DEFAULT_SPEAKER_LOCK,
      speakerLockSensitivity: DEFAULT_SPEAKER_LOCK_SENSITIVITY,
    }),
    {
      name: "t3-personal:voice-call-settings",
      storage: createJSONStorage(() => localStorage),
      merge: (persisted, current) => {
        const stored = (persisted ?? {}) as Partial<VoiceCallSettings>;
        const waitingFeedback = resolveWaitingFeedback(stored);
        return {
          ...current,
          ...stored,
          waitingFeedback,
          ...waitingFeedbackToFlags(waitingFeedback),
        };
      },
    },
  ),
);

/**
 * The local call's voice: Read aloud's model and voice when it reads with a local model, sent to
 * the fork server so calls on the desktop and the phone speak with it; null leaves the server's.
 */
export function localCallVoice(
  readAloud: Pick<ReadAloudSettings, "provider" | "model" | "voice" | "speed">,
): {
  readonly localVoiceModel: string;
  readonly localVoice: string;
  readonly localVoiceSpeed: number;
} | null {
  if (readAloud.provider !== "local") return null;
  return {
    localVoiceModel: readAloud.model,
    localVoice: readAloud.voice,
    localVoiceSpeed: readAloud.speed,
  };
}

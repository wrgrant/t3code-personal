import {
  DEFAULT_MIC_MODE,
  DEFAULT_PAUSE_MS,
  PAUSE_CHOICES_MS,
  VOICE_CALL_ENGINES,
  VOICE_MIC_MODES,
  type VoiceCallEngine,
  type VoiceMicMode,
} from "@t3tools/shared/personal/voiceCall";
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
  VOICE_CALL_ENGINES,
  VOICE_MIC_MODES,
  type VoiceCallEngine,
  type VoiceMicMode,
};

/** How long a silence ends William's turn: the choices Settings offers, and the default. */
export const END_OF_TURN_CHOICES_MS = PAUSE_CHOICES_MS;
export const DEFAULT_END_OF_TURN_MS = DEFAULT_PAUSE_MS;
/** Turn cues on a local call ("Got it", "One moment"), an experiment that starts on. */
export const DEFAULT_TURN_CUES = true;
/** Dynamic end of turn: finished sentences go sooner than the pause. On by default. */
export const DEFAULT_DYNAMIC_TURN = true;
/** Fast answers: spoken turns run at low effort and answer first. Opt-in. */
export const DEFAULT_FAST_ANSWERS = false;
/** Keep call audio for tuning the turn judge (the voice turn lab). On by default. */
export const DEFAULT_KEEP_CALL_AUDIO = true;
/** Voice reactions: on a local call, a fast model fills a long wait for the agent. On by default. */
export const DEFAULT_VOICE_REACTIONS = true;
/** Summarize long replies: speak a short summary of long or code-heavy replies. On by default. */
export const DEFAULT_SUMMARIZE_LONG_REPLIES = true;

export interface VoiceCallSettings {
  readonly engine: VoiceCallEngine;
  /** How the mic behaves on a call: open mic or push-to-talk; older saved settings lack it. */
  readonly micMode?: VoiceMicMode;
  /** Silence that ends his turn, for every engine; older saved settings lack it. */
  readonly endOfTurnMs?: number;
  /** Short spoken cues on a local call; older saved settings lack it. */
  readonly turnCues?: boolean;
  /** The words judge the wait: short answers sooner than the pause, trailing thoughts longer; older settings lack it. */
  readonly dynamicTurn?: boolean;
  /** Spoken turns run at low effort and answer first; older saved settings lack it. */
  readonly fastAnswers?: boolean;
  /** His mic audio is kept on the server for the voice turn lab; older saved settings lack it. */
  readonly keepCallAudio?: boolean;
  /** A fast model fills a long wait on a local call; older saved settings lack it. */
  readonly voiceReactions?: boolean;
  /** Long or code-heavy replies are spoken as a short summary; older saved settings lack it. */
  readonly summarizeLongReplies?: boolean;
}

export const useVoiceCallSettings = create<VoiceCallSettings>()(
  persist(
    (): VoiceCallSettings => ({
      engine: "codex",
      micMode: DEFAULT_MIC_MODE,
      endOfTurnMs: DEFAULT_END_OF_TURN_MS,
      turnCues: DEFAULT_TURN_CUES,
      dynamicTurn: DEFAULT_DYNAMIC_TURN,
      fastAnswers: DEFAULT_FAST_ANSWERS,
      keepCallAudio: DEFAULT_KEEP_CALL_AUDIO,
      voiceReactions: DEFAULT_VOICE_REACTIONS,
      summarizeLongReplies: DEFAULT_SUMMARIZE_LONG_REPLIES,
    }),
    {
      name: "t3-personal:voice-call-settings",
      storage: createJSONStorage(() => localStorage),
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

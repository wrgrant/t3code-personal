import {
  DEFAULT_PAUSE_MS,
  PAUSE_CHOICES_MS,
  VOICE_CALL_ENGINES,
  type VoiceCallEngine,
} from "@t3tools/shared/personal/voiceCall";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

/**
 * Which voice layer a call uses, in the order Settings › Personal offers them: the Codex
 * subscription (no key), fully local, then the OpenAI API key. Kept on the fork server and shared
 * with the phone (`VoiceSettingsSync`); this window's copy stands in when the server lacks the route.
 */
export { VOICE_CALL_ENGINES, type VoiceCallEngine };

/** How long a silence ends William's turn: the choices Settings offers, and the default. */
export const END_OF_TURN_CHOICES_MS = PAUSE_CHOICES_MS;
export const DEFAULT_END_OF_TURN_MS = DEFAULT_PAUSE_MS;

export interface VoiceCallSettings {
  readonly engine: VoiceCallEngine;
  /** Silence that ends his turn, for every engine; older saved settings lack it. */
  readonly endOfTurnMs?: number;
}

export const useVoiceCallSettings = create<VoiceCallSettings>()(
  persist((): VoiceCallSettings => ({ engine: "codex", endOfTurnMs: DEFAULT_END_OF_TURN_MS }), {
    name: "t3-personal:voice-call-settings",
    storage: createJSONStorage(() => localStorage),
  }),
);

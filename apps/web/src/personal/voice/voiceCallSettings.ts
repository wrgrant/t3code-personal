import { VOICE_CALL_ENGINES, type VoiceCallEngine } from "@t3tools/shared/personal/voiceCall";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

/**
 * Which voice layer a call uses, in the order Settings › Personal offers them: the Codex
 * subscription (no key), fully local, then the OpenAI API key. Saved per window.
 */
export { VOICE_CALL_ENGINES, type VoiceCallEngine };

/** How long a silence ends William's turn: the choices Settings offers, and the default. */
export const END_OF_TURN_CHOICES_MS = [1_000, 1_500, 2_000, 2_500, 3_000] as const;
export const DEFAULT_END_OF_TURN_MS = 1_500;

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

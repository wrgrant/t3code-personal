import { VOICE_CALL_ENGINES, type VoiceCallEngine } from "@t3tools/shared/personal/voiceCall";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

/**
 * Which voice layer a call uses, in the order Settings › Personal offers them: the Codex
 * subscription (no key), fully local, then the OpenAI API key. Saved per window.
 */
export { VOICE_CALL_ENGINES, type VoiceCallEngine };

export interface VoiceCallSettings {
  readonly engine: VoiceCallEngine;
}

export const useVoiceCallSettings = create<VoiceCallSettings>()(
  persist((): VoiceCallSettings => ({ engine: "codex" }), {
    name: "t3-personal:voice-call-settings",
    storage: createJSONStorage(() => localStorage),
  }),
);

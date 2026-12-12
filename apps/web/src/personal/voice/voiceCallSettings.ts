import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

/**
 * Which voice layer a call uses, in the order Settings › Personal offers them: the Codex
 * subscription (no key), fully local, then the OpenAI API key. Saved per window.
 */
export const VOICE_CALL_ENGINES = ["codex", "local", "openai"] as const;
export type VoiceCallEngine = (typeof VOICE_CALL_ENGINES)[number];

export interface VoiceCallSettings {
  readonly engine: VoiceCallEngine;
}

export const useVoiceCallSettings = create<VoiceCallSettings>()(
  persist((): VoiceCallSettings => ({ engine: "codex" }), {
    name: "t3-personal:voice-call-settings",
    storage: createJSONStorage(() => localStorage),
  }),
);

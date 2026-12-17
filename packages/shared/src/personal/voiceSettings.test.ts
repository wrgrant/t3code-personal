import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_VOICE_SETTINGS, readVoiceSettings } from "./voiceSettings.ts";

describe("voice settings", () => {
  it("keeps the local call's voice when a client posts only its own settings", () => {
    const saved = readVoiceSettings({ localVoiceModel: "qwen3-tts-0.6b", localVoice: "female-1" });
    expect(saved).toMatchObject({ localVoiceModel: "qwen3-tts-0.6b", localVoice: "female-1" });
    // The phone posts engine and pause only; the desktop's voice choice stays.
    expect(readVoiceSettings({ engine: "local", endOfTurnMs: 1500 }, saved)).toMatchObject({
      engine: "local",
      localVoiceModel: "qwen3-tts-0.6b",
      localVoice: "female-1",
    });
  });

  it("speaks with Kokoro by default and ignores values that aren't names", () => {
    expect(DEFAULT_VOICE_SETTINGS).toMatchObject({ localVoiceModel: "", localVoice: "" });
    expect(readVoiceSettings({ localVoiceModel: 3, localVoice: "x".repeat(161) })).toMatchObject({
      localVoiceModel: "",
      localVoice: "",
    });
  });
});

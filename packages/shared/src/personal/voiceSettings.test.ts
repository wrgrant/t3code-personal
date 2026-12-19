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

  it("keeps Read aloud's speed for calls, within its range", () => {
    expect(DEFAULT_VOICE_SETTINGS.localVoiceSpeed).toBe(1.1);
    const saved = readVoiceSettings({ localVoiceSpeed: 1.5 });
    expect(saved.localVoiceSpeed).toBe(1.5);
    // A client posting only its own settings keeps it; nonsense is ignored.
    expect(readVoiceSettings({ engine: "local" }, saved).localVoiceSpeed).toBe(1.5);
    expect(readVoiceSettings({ localVoiceSpeed: 4 }, saved).localVoiceSpeed).toBe(1.5);
  });

  it("summarizes long replies by default and keeps an explicit off choice", () => {
    expect(DEFAULT_VOICE_SETTINGS.summarizeLongReplies).toBe(true);
    const saved = readVoiceSettings({ summarizeLongReplies: false });
    expect(saved.summarizeLongReplies).toBe(false);
    expect(readVoiceSettings({ engine: "local" }, saved).summarizeLongReplies).toBe(false);
  });

  it("keeps speaker lock off by default with balanced sensitivity and validates presets", () => {
    expect(DEFAULT_VOICE_SETTINGS.speakerLock).toBe(false);
    expect(DEFAULT_VOICE_SETTINGS.speakerLockSensitivity).toBe("balanced");
    const saved = readVoiceSettings({ speakerLock: true, speakerLockSensitivity: "strict" });
    expect(saved.speakerLock).toBe(true);
    expect(saved.speakerLockSensitivity).toBe("strict");
    expect(readVoiceSettings({ engine: "local" }, saved)).toMatchObject({
      speakerLock: true,
      speakerLockSensitivity: "strict",
    });
    expect(
      readVoiceSettings({ speakerLockSensitivity: "bogus" }, saved).speakerLockSensitivity,
    ).toBe("strict");
  });
});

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

  it("defaults micMode to open, accepts push-to-talk, and ignores unknown values", () => {
    expect(DEFAULT_VOICE_SETTINGS.micMode).toBe("open");
    const saved = readVoiceSettings({ micMode: "push-to-talk" });
    expect(saved.micMode).toBe("push-to-talk");
    expect(readVoiceSettings({ engine: "local" }, saved).micMode).toBe("push-to-talk");
    expect(readVoiceSettings({ micMode: "bogus" }, saved).micMode).toBe("push-to-talk");
  });
});

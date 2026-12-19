import { describe, expect, it } from "@effect/vitest";

import { localCallVoice, selectWaitingFeedback } from "./voiceCallSettings";

describe("local call voice", () => {
  it("is Read aloud's model, voice and speed when it reads with a local model", () => {
    expect(
      localCallVoice({ provider: "local", model: "qwen3-tts-0.6b", voice: "male-1", speed: 1.5 }),
    ).toEqual({ localVoiceModel: "qwen3-tts-0.6b", localVoice: "male-1", localVoiceSpeed: 1.5 });
  });

  it("leaves the server's choice alone for system and hosted voices", () => {
    expect(
      localCallVoice({ provider: "system", model: "", voice: "Samantha", speed: 1 }),
    ).toBeNull();
    expect(
      localCallVoice({ provider: "elevenlabs", model: "v3", voice: "x", speed: 1 }),
    ).toBeNull();
  });
});

describe("waiting feedback settings", () => {
  it("migrates legacy booleans cleanly", () => {
    expect(selectWaitingFeedback({ engine: "local", turnCues: true, voiceReactions: false })).toBe(
      "cues",
    );
    expect(selectWaitingFeedback({ engine: "local", turnCues: false, voiceReactions: false })).toBe(
      "off",
    );
    expect(selectWaitingFeedback({ engine: "local", turnCues: true, voiceReactions: true })).toBe(
      "reactions",
    );
    expect(
      selectWaitingFeedback({
        engine: "local",
        waitingFeedback: "off",
        turnCues: true,
        voiceReactions: true,
      }),
    ).toBe("off");
  });
});

import { describe, expect, it } from "vite-plus/test";

import { localCallVoice } from "./voiceCallSettings";

describe("local call voice", () => {
  it("is Read aloud's model and voice when it reads with a local model", () => {
    expect(localCallVoice({ provider: "local", model: "qwen3-tts-0.6b", voice: "male-1" })).toEqual(
      { localVoiceModel: "qwen3-tts-0.6b", localVoice: "male-1" },
    );
  });

  it("leaves the server's choice alone for system and hosted voices", () => {
    expect(localCallVoice({ provider: "system", model: "", voice: "Samantha" })).toBeNull();
    expect(localCallVoice({ provider: "elevenlabs", model: "v3", voice: "x" })).toBeNull();
  });
});

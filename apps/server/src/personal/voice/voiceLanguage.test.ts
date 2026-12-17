import { assert, describe, it } from "@effect/vitest";

import { localSynthesisLanguage } from "../../speech/LocalSpeechSynthesis.ts";
import { voiceLanguage } from "./voiceLanguage.ts";

const KOKORO = ["en-us", "en-gb", "es", "fr-fr", "hi", "it", "ja", "pt-br", "zh"];

describe("local voice language", () => {
  it("asks Kokoro for British English for its British voices", () => {
    for (const voice of ["bm_george", "bf_emma"])
      for (const setting of ["en", "en-US", "EN-gb"])
        assert.strictEqual(
          localSynthesisLanguage(voiceLanguage(setting, voice), KOKORO),
          "en-gb",
          `${voice} ${setting}`,
        );
  });

  it("leaves every other voice and language as set", () => {
    assert.strictEqual(localSynthesisLanguage(voiceLanguage("en", "af_heart"), KOKORO), "en-us");
    assert.strictEqual(voiceLanguage("es", "bm_george"), "es");
    assert.strictEqual(voiceLanguage("en", "male-2"), "en");
  });
});

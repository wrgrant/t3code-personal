import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { prepareReplySpeech, SUMMARY_TIMEOUT, summaryPrompt } from "./replySpeech.ts";
import type { VoiceBrain } from "./voiceBrain.ts";

const LONG_PROSE = [
  "I checked the whole voice pipeline from the relay through the broker and local engine.",
  "Every reply currently passes through spokenSummary, which strips backticks and truncates at six hundred characters.",
  "That works fine for two-sentence answers, but when an agent writes a detailed status update with ten bullet points, file paths, and code snippets, listening to all of it aloud takes over a minute.",
  "With spokenVersion and the warm Haiku summarizer, short plain answers still stream sentence by sentence with zero added latency, while long or code-heavy replies get distilled into a crisp two-to-four sentence summary.",
  "Should I also enable this on Codex calls by default?",
].join(" ");

const CODE_HEAVY = [
  "Updated the broker hook:",
  "```ts",
  "export const prepareReplySpeech = Effect.fn('Voice.prepareReplySpeech')(function* (input) {",
  "  const spoken = spokenVersionOf(input.markdown);",
  "  if (!needsSpokenSummary(spoken)) return { text: spoken.text, source: 'spoken', ms: 0 };",
  "  return { text: leadSentences(spoken.text), source: 'fallback', ms: 0 };",
  "});",
  "```",
  "Ready to push to `personal`?",
].join("\n");

describe("prepareReplySpeech", () => {
  it.effect("speaks short plain replies directly without calling Haiku", () =>
    Effect.gen(function* () {
      let called = 0;
      const brain: VoiceBrain = {
        react: () => {
          called++;
          return Effect.succeed("should not be called");
        },
        close: () => undefined,
      };
      const result = yield* prepareReplySpeech({
        markdown: "Tests pass. Ready to merge into `main`?",
        brain,
      });
      assert.strictEqual(called, 0);
      assert.strictEqual(result.source, "spoken");
      assert.strictEqual(result.text, "Tests pass. Ready to merge into main?");
    }),
  );

  it.effect("summarizes long replies with the warm Haiku brain and keeps the question", () =>
    Effect.gen(function* () {
      let receivedPrompt = "";
      const brain: VoiceBrain = {
        react: () => Effect.fail({ message: "wrong method" }),
        summarize: (prompt) => {
          receivedPrompt = prompt;
          return Effect.succeed(
            "I reviewed the voice pipeline and switched long replies to a short spoken summary. Short replies still stream immediately. Should I also enable this on Codex calls by default? The details are on screen.",
          );
        },
        close: () => undefined,
      };
      const result = yield* prepareReplySpeech({ markdown: LONG_PROSE, brain });
      assert.strictEqual(result.source, "summary");
      assert.isTrue(receivedPrompt.includes("Summarize this reply for speech:"));
      assert.isTrue(receivedPrompt.includes("Keep any decision or question William must answer."));
      assert.isTrue(result.text.includes("Should I also enable this on Codex calls by default?"));
      assert.isTrue(result.text.endsWith("The details are on screen."));
    }),
  );

  it.effect("summarizes code-heavy replies (>40% non-speech) even when spoken words are few", () =>
    Effect.gen(function* () {
      let called = 0;
      const brain: VoiceBrain = {
        react: () => {
          called++;
          return Effect.succeed(
            "I updated the broker hook to summarize long replies. Ready to push to personal? The details are on screen.",
          );
        },
        close: () => undefined,
      };
      const result = yield* prepareReplySpeech({ markdown: CODE_HEAVY, brain });
      assert.strictEqual(called, 1);
      assert.strictEqual(result.source, "summary");
      assert.isTrue(result.text.includes("Ready to push to personal?"));
    }),
  );

  it.effect("falls back to the first two or three sentences when Haiku is slower than 2.5 s", () =>
    Effect.gen(function* () {
      const brain: VoiceBrain = {
        react: () => Effect.never,
        close: () => undefined,
      };
      const fiber = yield* Effect.forkChild(prepareReplySpeech({ markdown: LONG_PROSE, brain }));
      yield* TestClock.adjust(SUMMARY_TIMEOUT);
      const result = yield* Fiber.join(fiber);
      assert.strictEqual(result.source, "fallback");
      assert.strictEqual(
        result.text,
        "I checked the whole voice pipeline from the relay through the broker and local engine. Every reply currently passes through spokenSummary, which strips backticks and truncates at six hundred characters.",
      );
    }),
  );

  it.effect("falls back to the first two or three sentences when Haiku fails", () =>
    Effect.gen(function* () {
      const brain: VoiceBrain = {
        react: () => Effect.fail({ message: "process exited" }),
        close: () => undefined,
      };
      const result = yield* prepareReplySpeech({ markdown: LONG_PROSE, brain });
      assert.strictEqual(result.source, "fallback");
      assert.isTrue(result.text.startsWith("I checked the whole voice pipeline"));
    }),
  );

  it("includes already-spoken opening in the prompt so Haiku doesn't repeat it", () => {
    const prompt = summaryPrompt(LONG_PROSE, "I checked the whole voice pipeline.");
    assert.isTrue(prompt.includes('Already spoken aloud: "I checked the whole voice pipeline."'));
    assert.isTrue(prompt.includes("Summarize only the rest"));
  });

  it.effect("respects a custom timeout", () =>
    Effect.gen(function* () {
      const brain: VoiceBrain = {
        react: () => Effect.sleep(Duration.seconds(1)).pipe(Effect.as("Too late.")),
        close: () => undefined,
      };
      const fiber = yield* Effect.forkChild(
        prepareReplySpeech({ markdown: LONG_PROSE, brain, timeout: Duration.millis(100) }),
      );
      yield* TestClock.adjust(Duration.millis(100));
      const result = yield* Fiber.join(fiber);
      assert.strictEqual(result.source, "fallback");
    }),
  );
});

import { assert, describe, it } from "@effect/vitest";

import {
  leadSentences,
  needsSpokenSummary,
  spokenVersion,
  spokenVersionOf,
} from "./spokenVersion.ts";

const CODE_REPLY = [
  "Fixed the timeout. The broker now waits 2.5 seconds before it gives up.",
  "",
  "```ts",
  "const SUMMARY_TIMEOUT = Duration.millis(2_500);",
  "export const speak = (text: string) => say(text);",
  "```",
  "",
  "Run `pnpm exec vp test run apps/server/src/personal/voice/broker.test.ts` to check it.",
].join("\n");

const TABLE_REPLY = [
  "## Results",
  "",
  "Three of the five calls ended early.",
  "",
  "| Call | Engine | Ended |",
  "| --- | --- | --- |",
  "| 1 | codex | idle |",
  "| 2 | local | hung-up |",
  "",
  "Want me to dig into the idle ones?",
].join("\n");

const PATH_REPLY = [
  "I changed **two files**:",
  "",
  "- `apps/server/src/personal/voice/broker.ts:364` holds the hook",
  "- [replySpeech.ts](/Users/someone/Code/t3/apps/server/src/personal/voice/replySpeech.ts) has the logic",
  "",
  "See https://github.com/example/repo/pull/12 for the diff. Should I merge it?",
].join("\n");

describe("spokenVersion", () => {
  it("drops fenced code and long inline code, and says the code is on screen", () => {
    const spoken = spokenVersion(CODE_REPLY);
    assert.strictEqual(
      spoken,
      "Fixed the timeout. The broker now waits 2.5 seconds before it gives up. I put the code on screen. Run to check it.",
    );
    assert.notInclude(spoken, "Duration");
    assert.notInclude(spoken, "`");
  });

  it("keeps short inline code as a word", () => {
    assert.strictEqual(
      spokenVersion("Merged into `main` with `pnpm`."),
      "Merged into main with pnpm.",
    );
  });

  it("replaces a table with one phrase and drops headings", () => {
    assert.strictEqual(
      spokenVersion(TABLE_REPLY),
      "Three of the five calls ended early. There's a table on screen. Want me to dig into the idle ones?",
    );
  });

  it("drops paths, URLs and markdown syntax, keeps link labels that are words", () => {
    const spoken = spokenVersion(PATH_REPLY);
    assert.notInclude(spoken, "/");
    assert.notInclude(spoken, "*");
    assert.notInclude(spoken, "http");
    assert.include(spoken, "I changed two files.");
    assert.include(spoken, "holds the hook.");
    assert.include(spoken, "Should I merge it?");
  });

  it("names each kind of dropped block once", () => {
    const reply = "First:\n\n```\na\n```\n\nSecond:\n\n```\nb\n```\n\nDone.";
    assert.strictEqual(spokenVersion(reply), "First. I put the code on screen. Second. Done.");
  });

  it("handles fast answers' markers as voiceMarkers does", () => {
    assert.strictEqual(
      spokenVersion(
        "I'll rebuild the phone app now.\n\n[[continue: rebuild and upload the phone build]]",
      ),
      "I'll rebuild the phone app now.",
    );
    assert.strictEqual(spokenVersion("[[quiet]]"), "");
    assert.strictEqual(spokenVersion("Done, nothing new. [[quiet]]"), "Done, nothing new.");
  });

  it("turns list items into sentences", () => {
    assert.strictEqual(
      spokenVersion("Next steps:\n\n1. Stage the build\n2. Tell William\n- [x] tests pass"),
      "Next steps. Stage the build. Tell William. tests pass.",
    );
  });

  it("is deterministic", () => {
    assert.strictEqual(spokenVersion(PATH_REPLY), spokenVersion(PATH_REPLY));
  });
});

describe("needsSpokenSummary", () => {
  const words = (count: number) =>
    Array.from({ length: count }, (_, index) => `word${index}`).join(" ") + ".";

  it("leaves a short prose reply alone", () => {
    assert.isFalse(needsSpokenSummary(spokenVersionOf(words(80))));
  });

  it("summarizes past 80 spoken words", () => {
    assert.isTrue(needsSpokenSummary(spokenVersionOf(words(81))));
  });

  it("summarizes a short reply that is mostly code", () => {
    const spoken = spokenVersionOf(CODE_REPLY);
    assert.isBelow(spoken.words, 80);
    assert.isAbove(spoken.nonSpeech, 0.4);
    assert.isTrue(needsSpokenSummary(spoken));
  });

  it("counts a little code as speech enough", () => {
    const spoken = spokenVersionOf(`${words(60)} Merged into \`main\`.`);
    assert.isBelow(spoken.nonSpeech, 0.1);
    assert.isFalse(needsSpokenSummary(spoken));
  });
});

describe("leadSentences", () => {
  it("keeps two sentences, and a third while short", () => {
    assert.strictEqual(leadSentences("One. Two? Three! Four."), "One. Two? Three!");
    const long =
      "This sentence has quite a few words in it, more than most of the ones a voice says. ".repeat(
        3,
      );
    assert.strictEqual(
      leadSentences(long.trim()),
      "This sentence has quite a few words in it, more than most of the ones a voice says. This sentence has quite a few words in it, more than most of the ones a voice says.",
    );
  });
});

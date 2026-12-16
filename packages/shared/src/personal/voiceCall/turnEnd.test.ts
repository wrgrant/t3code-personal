import { describe, expect, it } from "vite-plus/test";

import { DYNAMIC_COMPLETE_MS, DYNAMIC_UNSURE_MS, judgeTurnEnding, turnWaitMs } from "./turnEnd.ts";

describe("judgeTurnEnding", () => {
  it.each([
    "Run the tests.",
    "Stop.",
    "stop",
    "Yes",
    "Cancel that.",
    "Can you check the build?",
    "What's it for?",
    "Which file is it in?",
    "I think so.",
    "That's what it is.",
    "Ship it!",
    "Go ahead and merge it.",
  ])("a finished thought: %s", (text) => {
    expect(judgeTurnEnding(text)).toBe("complete");
  });

  it.each([
    "I want you to",
    "I want you to.",
    "So the problem is",
    "Check the build and",
    "Check the build and.",
    "Let's look at the um",
    "Let's look at the, um.",
    "I was thinking we could, uh",
    "The thing is...",
    "The thing is…",
    "It's going to be, you know",
    "We should probably, I mean",
    "Let me think.",
    "Hold on.",
    "It kind of",
    "Because the tests,",
    "So",
    "If the build passes then the",
    "I'm going to look at it with",
    "We're",
    "Could you",
  ])("a trailing thought: %s", (text) => {
    expect(judgeTurnEnding(text)).toBe("unfinished");
  });

  it.each(["", "   ", "run the tests", "okay so the sidebar row looks off"])(
    "no clear sign: %s",
    (text) => {
      expect(judgeTurnEnding(text)).toBe("unsure");
    },
  );

  it("reads only the tail of a long turn", () => {
    const long =
      "So I was looking at the sidebar and, um, the rows are too tall. And the age is in the wrong place.";
    expect(judgeTurnEnding(long)).toBe("complete");
    expect(judgeTurnEnding(`${long} And then`)).toBe("unfinished");
  });
});

describe("turnWaitMs", () => {
  it("waits less for a finished thought, the whole pause for a trailing one", () => {
    expect(turnWaitMs("Run the tests.", 1_500)).toBe(DYNAMIC_COMPLETE_MS);
    expect(turnWaitMs("run the tests", 1_500)).toBe(DYNAMIC_UNSURE_MS);
    expect(turnWaitMs("I want you to", 1_500)).toBe(1_500);
    expect(turnWaitMs("I want you to", 3_000)).toBe(3_000);
  });

  it("never waits longer than the pause William set", () => {
    expect(turnWaitMs("run the tests", 750)).toBe(750);
    expect(turnWaitMs("Run the tests.", 500)).toBe(500);
  });
});

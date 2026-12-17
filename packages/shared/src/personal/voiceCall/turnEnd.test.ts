import { describe, expect, it } from "vite-plus/test";

import {
  DYNAMIC_COMPLETE_MS,
  DYNAMIC_LONG_TURN_MS,
  DYNAMIC_UNFINISHED_MS,
  DYNAMIC_UNSURE_MS,
  judgeTurnEnding,
  trailsOff,
  turnWaitMs,
} from "./turnEnd.ts";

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
    "Except for when it does, like when you turn the wheel and then.",
    "Of the clothoid task calculator in real time, or are we",
    "Of the clothoid task calculator in real time, or are we.",
    "It's probably fine, but then.",
    "So.",
    "But",
    "Or",
    "Because",
    "And so.",
    "It's not changing much, which",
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

/**
 * Real turns from a local call (13:08–13:09) that went to the thread as five messages: each split
 * came 0.5 s after a sentence end in a long turn, or at the 1.5 s pause after trailing words.
 * The words are what the local loop judged at the pause (`soFar`, pieces as transcribed).
 */
const SPLIT_CALL = {
  utt4: "By the way, for this clothoid planner thing, I feel like it would be really helpful for me to understand the architecture of how this thing works. Can you make me like a very high-level architecture diagram that kind of shows like what's happening during when you know a sequence diagram how the samples from the camera are coming in and updating the endpoint, and that we are. Factoring that stuff into account smoothly.",
  utt4Fragment:
    "how the samples from the camera are coming in and updating the endpoint, and that we are. Factoring",
  utt6: "you know, because basically the the curvature that you've kind of started with is only getting refined over time. It's probably not like ridiculously changing, you know what I mean? Except for when it does, like when you turn the wheel and then.",
  utt7: "And the model decides that it's going to yeah. Change because you started to turn left, and so now instead of going straight into the into the fence, it's now going to take the left turn, like that kind of thing.",
  utt8: "So, obviously, like our system needs to be able to react in updates to updates in real time but then, like, how does that actually, you know what I mean? Like, how does that actually work and stuff, and how are the updates factored in? Are we actually like running some kind of solver thing in real time constantly, or is it just like looking at the curvature?",
  /** Another call (12:55): the turn closed on these words. */
  orAreWe: "Of the clothoid task calculator in real time, or are we",
};

describe("turnWaitMs", () => {
  it("answers a short finished turn fast, and waits a second when it gives no sign", () => {
    expect(turnWaitMs("Run the tests.", 1_500)).toBe(DYNAMIC_COMPLETE_MS);
    expect(turnWaitMs("Yes, do it.", 1_500)).toBe(DYNAMIC_COMPLETE_MS);
    expect(turnWaitMs("Can you check the build?", 1_500)).toBe(DYNAMIC_COMPLETE_MS);
    expect(turnWaitMs("run the tests", 1_500)).toBe(DYNAMIC_UNSURE_MS);
  });

  it("never makes a short answer wait longer than the pause William set", () => {
    expect(turnWaitMs("run the tests", 750)).toBe(750);
    expect(turnWaitMs("Run the tests.", 400)).toBe(400);
  });

  it("waits 3 s, or his pause if longer, after trailing words", () => {
    expect(turnWaitMs("I want you to", 1_500)).toBe(DYNAMIC_UNFINISHED_MS);
    expect(turnWaitMs("I want you to", 750)).toBe(DYNAMIC_UNFINISHED_MS);
    expect(turnWaitMs("I want you to", 4_000)).toBe(4_000);
    expect(turnWaitMs(SPLIT_CALL.utt6, 1_500)).toBe(DYNAMIC_UNFINISHED_MS);
    expect(turnWaitMs(SPLIT_CALL.orAreWe, 1_500)).toBe(DYNAMIC_UNFINISHED_MS);
  });

  it("treats a long turn's unpunctuated last words as a trailing fragment", () => {
    expect(turnWaitMs(SPLIT_CALL.utt4Fragment, 1_500)).toBe(DYNAMIC_UNFINISHED_MS);
    expect(trailsOff(SPLIT_CALL.utt4Fragment)).toBe(true);
    // A short turn with no punctuation is only unsure.
    expect(trailsOff("run the tests")).toBe(false);
  });

  it("doesn't end a long thinking-out-loud turn half a second after a sentence or a question", () => {
    for (const text of [SPLIT_CALL.utt4, SPLIT_CALL.utt7, SPLIT_CALL.utt8]) {
      expect(judgeTurnEnding(text)).toBe("complete");
      expect(turnWaitMs(text, 1_500)).toBe(DYNAMIC_LONG_TURN_MS);
      expect(turnWaitMs(text, 2_500)).toBe(2_500);
      expect(trailsOff(text)).toBe(false);
    }
  });
});

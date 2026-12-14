import { describe, expect, it } from "vite-plus/test";

import { createUtteranceDetector } from "./utteranceDetector.ts";

const chunk = (amplitude: number) =>
  Float32Array.from({ length: 1_600 }, (_, index) => amplitude * Math.sin(index / 3));

function detector() {
  const events: Array<string> = [];
  const utterances: Array<Float32Array> = [];
  const detect = createUtteranceDetector({
    onSpeechStart: () => events.push("start"),
    onUtterance: (pcm) => {
      events.push("utterance");
      utterances.push(pcm);
    },
  });
  const feed = (amplitude: number, count: number) => {
    for (let index = 0; index < count; index++) detect.push(chunk(amplitude));
  };
  return { detect, events, utterances, feed };
}

describe("utterance detector", () => {
  it("finds one utterance between silences, with its lead-in", () => {
    const { events, utterances, feed } = detector();
    feed(0.002, 10);
    feed(0.2, 10);
    feed(0.002, 10);
    expect(events).toEqual(["start", "utterance"]);
    // 10 loud chunks, up to 3 of lead-in and the 8 quiet chunks that ended it.
    expect(utterances[0]!.length).toBeGreaterThanOrEqual(18 * 1_600);
  });

  it("ignores a click too short to be speech", () => {
    const { events, feed } = detector();
    feed(0.002, 10);
    feed(0.2, 1);
    feed(0.002, 10);
    expect(events).toEqual([]);
  });

  it("needs louder speech while the voice plays, so its echo doesn't cut in", () => {
    const { detect, events, feed } = detector();
    feed(0.002, 10);
    detect.setPlaying(true);
    feed(0.02, 6);
    expect(events).toEqual([]);
    feed(0.2, 3);
    expect(events).toEqual(["start"]);
  });
});

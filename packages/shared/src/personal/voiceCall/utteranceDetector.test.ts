import { describe, expect, it } from "vite-plus/test";

import { createSpeechActivity, createUtteranceDetector } from "./utteranceDetector.ts";

const chunk = (amplitude: number) =>
  Float32Array.from({ length: 1_600 }, (_, index) => amplitude * Math.sin(index / 3));

function detector() {
  const events: Array<string> = [];
  const utterances: Array<Float32Array> = [];
  const detect = createUtteranceDetector({
    onSpeechStart: () => events.push("start"),
    onUtterance: (pcm, continues) => {
      events.push(continues ? "piece" : "utterance");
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
    feed(0.002, 16);
    expect(events).toEqual(["start", "utterance"]);
    // 10 loud chunks, up to 3 of lead-in and the 15 quiet chunks (1.5 s) that ended it.
    expect(utterances[0]!.length).toBeGreaterThanOrEqual(25 * 1_600);
  });

  it("ends the utterance in progress on a tap, however short, and does nothing when quiet", () => {
    const { detect, events, feed } = detector();
    detect.endTurn();
    expect(events).toEqual([]);
    feed(0.002, 10);
    // Two loud chunks start speech; one more is under the usual minimum to send.
    feed(0.2, 3);
    detect.endTurn();
    expect(events).toEqual(["start", "utterance"]);
    // The next sound starts a new utterance.
    feed(0.002, 5);
    feed(0.2, 5);
    expect(events).toEqual(["start", "utterance", "start"]);
  });

  it("keeps one utterance through a mid-sentence pause shorter than the end-of-turn window", () => {
    const { events, utterances, feed } = detector();
    feed(0.002, 10);
    feed(0.2, 10);
    // A one-second pause to think: not the end of the turn.
    feed(0.002, 10);
    feed(0.2, 10);
    expect(events).toEqual(["start"]);
    feed(0.002, 15);
    expect(events).toEqual(["start", "utterance"]);
    expect(utterances[0]!.length).toBeGreaterThanOrEqual(45 * 1_600);
  });

  it("takes a shorter window from the call's setting", () => {
    const events: Array<string> = [];
    const detect = createUtteranceDetector({
      endSilenceMs: 800,
      onSpeechStart: () => events.push("start"),
      onUtterance: () => events.push("utterance"),
    });
    for (let index = 0; index < 10; index++) detect.push(chunk(0.2));
    for (let index = 0; index < 8; index++) detect.push(chunk(0.002));
    expect(events).toEqual(["start", "utterance"]);
  });

  it("changes its window mid-call, so the next pause is judged by the new one", () => {
    const { detect, events, feed } = detector();
    feed(0.2, 10);
    feed(0.002, 10);
    // 1 s of quiet under the 1.5 s default: still one utterance.
    expect(events).toEqual(["start"]);
    detect.setEndSilenceMs(500);
    feed(0.002, 1);
    expect(events).toEqual(["start", "utterance"]);
    detect.setEndSilenceMs(3_000);
    feed(0.2, 10);
    feed(0.002, 20);
    expect(events).toEqual(["start", "utterance", "start"]);
    feed(0.002, 10);
    expect(events).toEqual(["start", "utterance", "start", "utterance"]);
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

describe("a turn longer than 30 s", () => {
  it("goes in 30 s pieces and ends only when he stops", () => {
    const { events, utterances, feed } = detector();
    feed(0.002, 10);
    // 70 s of talk, a breath every second.
    for (let second = 0; second < 70; second++) {
      feed(0.2, 9);
      feed(0.002, 1);
    }
    expect(events).toEqual(["start", "piece", "piece"]);
    feed(0.002, 16);
    expect(events).toEqual(["start", "piece", "piece", "utterance"]);
    // Every chunk he said is in one piece or another.
    const total = utterances.reduce((size, pcm) => size + pcm.length, 0);
    expect(total).toBeGreaterThanOrEqual(700 * 1_600);
  });

  it("sends the turn's end even when he stops right after a piece", () => {
    const { events, feed } = detector();
    feed(0.002, 10);
    for (let second = 0; second < 30; second++) {
      feed(0.2, 9);
      feed(0.002, 1);
    }
    feed(0.002, 16);
    expect(events).toEqual(["start", "piece", "utterance"]);
  });
});

describe("a steady sound in the room (a TV, a fan)", () => {
  it("doesn't hold William's turn open while the TV plays", () => {
    const { events, feed } = detector();
    feed(0.002, 10);
    feed(0.2, 20);
    // The TV comes on as he finishes, louder than the quiet room the floor learned.
    feed(0.05, 120);
    expect(events).toEqual(["start", "utterance"]);
    // And the TV alone doesn't start another one.
    feed(0.05, 100);
    expect(events).toEqual(["start", "utterance"]);
    // He is still heard over it.
    feed(0.4, 10);
    expect(events).toEqual(["start", "utterance", "start"]);
  });

  it("keeps a long, continuous sentence with breaths as one utterance", () => {
    const { events, feed } = detector();
    feed(0.002, 10);
    for (let phrase = 0; phrase < 15; phrase++) {
      feed(0.2, 9);
      feed(0.002, 1);
    }
    expect(events).toEqual(["start"]);
  });
});

describe("speech activity (Codex and OpenAI calls)", () => {
  it("says he stopped when a steady sound outlasts his speech", () => {
    const changes: Array<boolean> = [];
    const activity = createSpeechActivity({ onChange: (speaking) => changes.push(speaking) });
    for (let index = 0; index < 10; index++) activity.push(chunk(0.002));
    for (let index = 0; index < 10; index++) activity.push(chunk(0.2));
    for (let index = 0; index < 120; index++) activity.push(chunk(0.05));
    expect(changes.at(-1)).toBe(false);
  });

  it("says when William starts, repeats while he talks, and says when he stops", () => {
    const changes: Array<boolean> = [];
    const activity = createSpeechActivity({ onChange: (speaking) => changes.push(speaking) });
    const feed = (amplitude: number, count: number) => {
      for (let index = 0; index < count; index++) activity.push(chunk(amplitude));
    };
    feed(0.002, 10);
    expect(changes).toEqual([]);
    // 2.5 s of talk with a 0.2 s breath in it: one turn, "speaking" repeated each second.
    feed(0.2, 12);
    feed(0.002, 2);
    feed(0.2, 11);
    expect(changes).toEqual([true, true, true]);
    feed(0.002, 3);
    expect(changes).toEqual([true, true, true, false]);
    // A cough-length blip doesn't count as speech.
    feed(0.2, 1);
    feed(0.002, 5);
    expect(changes).toHaveLength(4);
  });
});

describe("dynamic end of turn in the detector", () => {
  function dynamic() {
    const events: Array<string> = [];
    const pauses: Array<{ id: number; length: number }> = [];
    const ends: Array<number> = [];
    const detect = createUtteranceDetector({
      pauseMs: 300,
      onSpeechStart: () => events.push("start"),
      onPause: (pcm, id) => {
        events.push(`pause ${id}`);
        pauses.push({ id, length: pcm.length });
      },
      onUtterance: (pcm, continues) => {
        events.push(continues ? "piece" : "end");
        ends.push(pcm.length);
      },
    });
    const feed = (amplitude: number, count: number) => {
      for (let index = 0; index < count; index++) detect.push(chunk(amplitude));
    };
    return { detect, events, pauses, ends, feed };
  }

  it("sends what's heard at a short pause, and ends the turn at the judged wait", () => {
    const { detect, events, pauses, ends, feed } = dynamic();
    feed(0.002, 10);
    feed(0.2, 10);
    feed(0.002, 3);
    expect(events).toEqual(["start", "pause 1"]);
    expect(pauses[0]!.length).toBeGreaterThanOrEqual(13 * 1_600);
    // "Run the tests." was judged finished: half a second of quiet ends it.
    detect.judgePause(1, 500);
    feed(0.002, 1);
    expect(events).toEqual(["start", "pause 1"]);
    feed(0.002, 1);
    // The turn's end is only silence, so it carries no audio.
    expect(events).toEqual(["start", "pause 1", "end"]);
    expect(ends).toEqual([0]);
  });

  it("ends at once when the words come back judged after he has already been quiet long enough", () => {
    const { detect, events, feed } = dynamic();
    feed(0.002, 10);
    feed(0.2, 10);
    feed(0.002, 7);
    detect.judgePause(1, 500);
    expect(events).toEqual(["start", "pause 1", "end"]);
  });

  it("keeps the turn going when he speaks again, ignoring the stale judgment", () => {
    const { detect, events, ends, feed } = dynamic();
    feed(0.002, 10);
    feed(0.2, 10);
    feed(0.002, 3);
    feed(0.2, 10);
    // The first pause's words ("Run the tests.") come back after he went on.
    detect.judgePause(1, 500);
    feed(0.002, 3);
    expect(events).toEqual(["start", "pause 1", "pause 2"]);
    // "…and then" trails off: the whole 1.5 s pause.
    detect.judgePause(2, 1_500);
    feed(0.002, 11);
    expect(events).toEqual(["start", "pause 1", "pause 2"]);
    feed(0.002, 1);
    expect(events).toEqual(["start", "pause 1", "pause 2", "end"]);
    expect(ends).toEqual([0]);
  });

  it("waits the whole pause when the words never come back judged", () => {
    const { events, feed } = dynamic();
    feed(0.002, 10);
    feed(0.2, 10);
    feed(0.002, 14);
    expect(events).toEqual(["start", "pause 1"]);
    feed(0.002, 1);
    expect(events).toEqual(["start", "pause 1", "end"]);
  });

  it("keeps the turn open past the pause when the words trail off", () => {
    const { detect, events, feed } = dynamic();
    // "…when you turn the wheel and then." was judged trailing: 3 s, not the 1.5 s pause.
    feed(0.002, 10);
    feed(0.2, 10);
    feed(0.002, 3);
    detect.judgePause(1, 3_000);
    feed(0.002, 26);
    expect(events).toEqual(["start", "pause 1"]);
    // He goes on at 2.9 s: the same turn.
    feed(0.2, 10);
    feed(0.002, 3);
    expect(events).toEqual(["start", "pause 1", "pause 2"]);
    detect.judgePause(2, 500);
    feed(0.002, 2);
    expect(events).toEqual(["start", "pause 1", "pause 2", "end"]);
  });
});

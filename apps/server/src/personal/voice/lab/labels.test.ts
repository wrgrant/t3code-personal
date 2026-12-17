import { assert, describe, it } from "@effect/vitest";

import {
  backLabelRecord,
  behaviourLabel,
  estimateSpeechMs,
  labelPauses,
  mp3DurationMs,
  speechSegments,
} from "./labels.ts";

/** Audio with speech (a loud tone) over `spans` ms and faint room noise elsewhere. */
const audio = (durationMs: number, spans: ReadonlyArray<[number, number]>) => {
  const pcm = new Int16Array(durationMs * 16);
  for (let i = 0; i < pcm.length; i++) pcm[i] = i % 2 === 0 ? 30 : -30;
  for (const [from, to] of spans)
    for (let i = from * 16; i < to * 16; i++) pcm[i] = Math.round(Math.sin(i / 5) * 8000);
  return pcm;
};

const pause = (startMs: number, nextSpeechMs: number | null) => ({
  startMs,
  endMs: nextSpeechMs ?? startMs + 20_000,
  nextSpeechMs,
});

describe("speech segments", () => {
  it("finds speech, merges gaps under 300 ms and drops blips", () => {
    const pcm = audio(6_000, [
      [500, 1_500],
      [1_700, 2_000], // a 200 ms gap: the same stretch
      [3_000, 4_000],
      [5_000, 5_050], // a 50 ms click
    ]);
    assert.deepStrictEqual(speechSegments(pcm), [
      { startMs: 500, endMs: 2_000 },
      { startMs: 3_000, endMs: 4_000 },
    ]);
  });

  it("ignores gap-filled zeros when learning the room", () => {
    const pcm = audio(4_000, [[1_000, 2_000]]);
    pcm.fill(0, 2_500 * 16);
    assert.deepStrictEqual(speechSegments(pcm), [{ startMs: 1_000, endMs: 2_000 }]);
  });
});

describe("behaviour labels", () => {
  const reply = (startMs: number, endMs: number) => ({ startMs, endMs, estimated: false });

  it("keep-going: he spoke again within N s with nothing sent or said", () => {
    assert.strictEqual(behaviourLabel(pause(1_000, 3_000), [], [], 6_000), "keep-going");
    assert.strictEqual(behaviourLabel(pause(1_000, 8_000), [], [], 6_000), "unclear");
    assert.strictEqual(behaviourLabel(pause(1_000, 8_000), [], [], 10_000), "keep-going");
  });

  it("true-end: sent, then quiet until the reply finished", () => {
    const sends = [{ atMs: 1_600, text: "Do it." }];
    assert.strictEqual(
      behaviourLabel(pause(1_000, 9_000), sends, [reply(3_000, 6_000)], 6_000),
      "true-end",
    );
    assert.strictEqual(
      behaviourLabel(pause(1_000, null), sends, [reply(3_000, 6_000)], 6_000),
      "true-end",
    );
  });

  it("cut-in: sent, and he talked over the reply", () => {
    const sends = [{ atMs: 1_600, text: "Do it." }];
    assert.strictEqual(
      behaviourLabel(pause(1_000, 4_000), sends, [reply(3_000, 6_000)], 6_000),
      "cut-in",
    );
  });

  it("wrong-end: sent, but he went on before any reply", () => {
    const sends = [{ atMs: 1_600, text: "And then." }];
    assert.strictEqual(
      behaviourLabel(pause(1_000, 2_500), sends, [reply(3_000, 6_000)], 6_000),
      "wrong-end",
    );
  });
});

describe("pause labels", () => {
  const speech = [
    { startMs: 0, endMs: 1_000 },
    { startMs: 1_500, endMs: 3_000 },
    { startMs: 9_000, endMs: 10_000 },
  ];
  const sends = [{ atMs: 3_600, text: "First turn." }];
  const replies = [{ startMs: 5_000, endMs: 7_000, estimated: false }];

  it("labels every pause of 300 ms or more by behaviour when nothing was tapped", () => {
    const labels = labelPauses({ speech, durationMs: 12_000, sends, replies, taps: [] });
    assert.deepStrictEqual(
      labels.map((entry) => [entry.startMs, entry.endMs, entry.label, entry.labelSource]),
      [
        [1_000, 1_500, "keep-going", "behaviour"],
        [3_000, 9_000, "true-end", "behaviour"],
        [10_000, 12_000, "unclear", "behaviour"],
      ],
    );
  });

  it("takes taps as the truth: tapped pauses reply now, the rest keep listening", () => {
    const labels = labelPauses({
      speech,
      durationMs: 12_000,
      sends,
      replies,
      taps: [{ atMs: 3_400, source: "space" }],
    });
    assert.deepStrictEqual(
      labels.map((entry) => [entry.label, entry.labelSource, entry.behaviour]),
      [
        ["keep-listening", "tap", "keep-going"],
        ["reply-now", "tap", "true-end"],
        ["keep-listening", "tap", "unclear"],
      ],
    );
  });

  it("gives a tap made while still talking to the pause that follows", () => {
    const labels = labelPauses({
      speech,
      durationMs: 12_000,
      sends: [],
      replies: [],
      taps: [{ atMs: 2_200, source: "tap" }],
    });
    assert.deepStrictEqual(
      labels.map((entry) => entry.label),
      ["keep-listening", "reply-now", "keep-listening"],
    );
  });

  it("carries the words heard before each pause", () => {
    const labels = labelPauses({
      speech,
      durationMs: 12_000,
      sends,
      replies,
      taps: [],
      soFar: [
        { atMs: 1_300, text: "so I was thinking" },
        { atMs: 3_300, text: "so I was thinking we ship it." },
      ],
    });
    assert.deepStrictEqual(
      labels.map((entry) => entry.soFar),
      ["so I was thinking", "so I was thinking we ship it.", "so I was thinking we ship it."],
    );
  });
});

describe("back-labelling saved transcripts", () => {
  it("labels joins, wrong ends, true ends and cut-ins from arrival times", () => {
    const labels = backLabelRecord({
      callId: "local-1",
      transcript: [
        { at: 1_000, speaker: "you", text: "So the wheel turns" },
        { at: 3_000, speaker: "you", text: "and then." },
        { at: 3_100, speaker: "call", text: "Sent to the thread: So the wheel turns and then." },
        { at: 4_000, speaker: "you", text: "And the model decides." },
        { at: 4_100, speaker: "call", text: "Sent to the thread: And the model decides." },
        { at: 6_000, speaker: "voice", text: "Okay." },
        { at: 20_000, speaker: "you", text: "Next thing." },
        { at: 20_100, speaker: "call", text: "Sent to the thread: Next thing." },
        {
          at: 21_000,
          speaker: "voice",
          text: "Here is a long answer that goes on for a good while yet.",
        },
        { at: 22_000, speaker: "you", text: "Stop." },
      ],
    });
    assert.deepStrictEqual(
      labels.map((entry) => [entry.at, entry.label, entry.soFar]),
      [
        [1_000, "keep-going", "So the wheel turns"],
        [3_100, "wrong-end", "So the wheel turns and then."],
        [4_100, "true-end", "And the model decides."],
        [20_100, "cut-in", "Next thing."],
      ],
    );
    assert.isTrue(labels.every((entry) => entry.timing === "transcript"));
  });

  it("returns nothing for something that isn't a call record", () => {
    assert.deepStrictEqual(backLabelRecord(null), []);
    assert.deepStrictEqual(backLabelRecord({ callId: 3 }), []);
  });
});

describe("reply length", () => {
  it("reads an MP3's length from its frame headers", () => {
    // MPEG-2 Layer III, 24 kHz, 48 kbps: 576 samples, 144 bytes a frame.
    const frame = new Uint8Array(144);
    frame.set([0xff, 0xf3, 0x64, 0x00]);
    const mp3 = new Uint8Array(144 * 125);
    for (let i = 0; i < 125; i++) mp3.set(frame, i * 144);
    assert.strictEqual(mp3DurationMs(mp3), 3_000);
    assert.strictEqual(mp3DurationMs(new Uint8Array(10)), 0);
  });

  it("estimates speech from words when no audio is known", () => {
    assert.strictEqual(
      estimateSpeechMs("one two three four five six seven eight nine ten eleven twelve thirteen"),
      5_300,
    );
  });
});

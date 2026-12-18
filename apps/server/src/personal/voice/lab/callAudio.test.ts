// oxlint-disable effecttsgo/node-builtin-import -- a real temporary folder, as the server keeps calls.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";

import { type CallRecordLike, makeCallAudioRecorder, type Timeline } from "./callAudio.ts";
import { decodeFlac } from "./flac.ts";

let dir = "";
beforeEach(() => {
  dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "voice-lab-"));
});
afterEach(() => {
  NodeFS.rmSync(dir, { recursive: true, force: true });
});

/** `ms` of 16 kHz audio: a loud tone for speech, else faint noise. */
const pcm = (ms: number, loud: boolean) => {
  const out = new Float32Array(ms * 16);
  for (let i = 0; i < out.length; i++)
    out[i] = loud ? Math.sin(i / 5) * 0.3 : i % 2 === 0 ? 0.001 : -0.001;
  return out;
};
const joined = (...parts: ReadonlyArray<Float32Array>) => {
  const out = new Float32Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const record = (
  callId: string,
  engine: string,
  startedAt: number,
  transcript: CallRecordLike["transcript"] = [],
) => ({
  callId,
  engine,
  startedAt,
  transcript,
});

const readTimeline = (callId: string) =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(dir, callId, "timeline.json"), "utf8")) as Timeline;

describe("call audio recorder", () => {
  it("keeps a local call's pieces on one clock and labels its pauses", async () => {
    let now = 0;
    const recorder = makeCallAudioRecorder({ dir, enabled: () => true, now: () => now });
    const callId = "local-1-1";
    // A pause piece: 1 s of speech then 300 ms quiet, arriving at 10.3 s.
    now = 10_400;
    recorder.heard(callId, joined(pcm(1_000, true), pcm(300, false)), true, 10_300, {
      text: "So the wheel",
      turn: false,
      soFar: "So the wheel",
    });
    // He goes on: 200 ms more quiet, then 800 ms speech and the 1.5 s end-of-turn silence.
    now = 12_900;
    recorder.heard(
      callId,
      joined(pcm(200, false), pcm(800, true), pcm(1_500, false)),
      false,
      12_800,
      {
        text: "turns and stops.",
        turn: true,
      },
    );
    // The reply plays from 14 s for 3 s (an MP3 of 125 MPEG-2 frames).
    now = 14_000;
    const frame = new Uint8Array(144);
    frame.set([0xff, 0xf3, 0x64, 0x00]);
    const mp3 = new Uint8Array(144 * 125);
    for (let i = 0; i < 125; i++) mp3.set(frame, i * 144);
    recorder.reply(callId, mp3, "Okay.");
    // His next turn starts 20 s in: a gap of silence on the clock.
    now = 22_100;
    recorder.heard(callId, joined(pcm(1_000, true), pcm(1_500, false)), false, 22_000, {
      text: "Next.",
      turn: true,
    });
    await recorder.finish(record(callId, "local", 8_000));

    assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(dir, callId)).sort(), [
      "audio.flac",
      "timeline.json",
    ]);
    const timeline = readTimeline(callId);
    assert.strictEqual(timeline.audioStartedAt, 9_000);
    assert.strictEqual(timeline.recordOffsetMs, 1_000);
    assert.deepStrictEqual(
      timeline.pieces.map((piece) => [piece.startMs, piece.endMs, piece.continues]),
      [
        [0, 1_300, true],
        [1_300, 3_800, false],
        [10_500, 13_000, false],
      ],
    );
    assert.deepStrictEqual(timeline.sends, [
      { atMs: 3_900, text: "So the wheel turns and stops." },
      { atMs: 13_100, text: "Next." },
    ]);
    assert.deepStrictEqual(timeline.replies, [
      { startMs: 5_000, endMs: 8_000, estimated: false, text: "Okay." },
    ]);
    assert.deepStrictEqual(
      timeline.pauses.map((entry) => [entry.startMs, entry.endMs, entry.label]),
      [
        [1_000, 1_500, "keep-going"],
        [2_300, 10_500, "true-end"],
        [11_500, 13_000, "unclear"],
      ],
    );
    assert.strictEqual(timeline.pauses[0]!.soFar, "So the wheel");
    const audio = decodeFlac(NodeFS.readFileSync(NodePath.join(dir, callId, "audio.flac")));
    assert.strictEqual(audio.pcm.length, 13_000 * 16);
    // The gap between turns is silence.
    assert.isTrue(audio.pcm.subarray(4_000 * 16, 10_000 * 16).every((sample) => sample === 0));
  });

  it("keeps each end of playback the client reports, with its reason, on the call's clock", async () => {
    let now = 0;
    const recorder = makeCallAudioRecorder({ dir, enabled: () => true, now: () => now });
    const callId = "local-2-1";
    now = 10_400;
    recorder.heard(callId, joined(pcm(1_000, true), pcm(1_500, false)), false, 10_300, {
      text: "What's left?",
      turn: true,
    });
    recorder.playback(
      callId,
      { kind: "reply", reason: "barge-in", itemId: 1, playedMs: 2_100, level: 0.04, bar: 0.02 },
      14_000,
    );
    recorder.playback(
      callId,
      { kind: "reply", reason: "resumed", itemId: 1, playedMs: 1_400 },
      15_600,
    );
    recorder.playback(callId, { kind: "cue", reason: "superseded", text: "One moment." }, 16_000);
    await recorder.finish(record(callId, "local", 8_000));
    const timeline = readTimeline(callId);
    assert.deepStrictEqual(
      timeline.playback.map((event) => [event.atMs, event.kind, event.reason, event.itemId]),
      [
        [6_200, "reply", "barge-in", 1],
        [7_800, "reply", "resumed", 1],
        [8_200, "cue", "superseded", undefined],
      ],
    );
    assert.strictEqual(timeline.playback[0]!.level, 0.04);
  });

  it("aligns a Codex call's streamed mic with its record's sends and replies", async () => {
    const recorder = makeCallAudioRecorder({ dir, enabled: () => true, now: () => 0 });
    const callId = "codex-abc";
    recorder.clientAudio(
      callId,
      joined(pcm(500, false), pcm(1_000, true), pcm(500, false)),
      102_000,
    );
    recorder.clientAudio(callId, joined(pcm(4_000, false), pcm(1_000, true)), 107_000);
    await recorder.finish(
      record(callId, "codex-subscription", 99_000, [
        { at: 101_000, speaker: "you", text: "Ship it." },
        { at: 102_000, speaker: "call", text: "Sent to the thread: Ship it." },
        { at: 103_000, speaker: "voice", text: "Shipping it now." },
      ]),
    );
    const timeline = readTimeline(callId);
    assert.strictEqual(timeline.audioStartedAt, 100_000);
    assert.strictEqual(timeline.recordOffsetMs, 1_000);
    assert.deepStrictEqual(timeline.sends, [{ atMs: 2_000, text: "Ship it." }]);
    assert.strictEqual(timeline.replies[0]!.startMs, 3_000);
    assert.isTrue(timeline.replies[0]!.estimated);
    assert.deepStrictEqual(timeline.speech, [
      { startMs: 500, endMs: 1_500 },
      { startMs: 6_000, endMs: 7_000 },
    ]);
    assert.strictEqual(timeline.pauses[0]!.label, "true-end");
  });

  it("keeps nothing when the setting is off", async () => {
    const recorder = makeCallAudioRecorder({ dir, enabled: () => false, now: () => 0 });
    recorder.heard("local-2-1", pcm(1_000, true), false, 5_000, { text: "Hi.", turn: true });
    recorder.clientAudio("codex-x", pcm(1_000, true), 5_000);
    recorder.tap({ callId: "local-2-1", at: 5_000, source: "tap" }, 5_000);
    assert.isFalse(recorder.keeping("local-2-1"));
    await recorder.finish(record("local-2-1", "local", 0));
    assert.deepStrictEqual(NodeFS.readdirSync(dir), []);
  });

  it("decides once per call: switching the setting mid-call changes the next call", async () => {
    let enabled = true;
    const recorder = makeCallAudioRecorder({ dir, enabled: () => enabled, now: () => 0 });
    recorder.heard("local-3-1", pcm(1_000, true), false, 5_000, { text: "Hi.", turn: true });
    enabled = false;
    recorder.heard("local-3-1", pcm(1_000, true), false, 9_000, { text: "Again.", turn: true });
    recorder.heard("local-3-2", pcm(1_000, true), false, 9_000, { text: "Hi.", turn: true });
    await recorder.finish(record("local-3-1", "local", 0));
    await recorder.finish(record("local-3-2", "local", 0));
    assert.deepStrictEqual(NodeFS.readdirSync(dir), ["local-3-1"]);
  });

  it("stores taps as the call's labels, with the pieces heard since the last tap", async () => {
    const recorder = makeCallAudioRecorder({ dir, enabled: () => true, now: () => 0 });
    const callId = "local-4-1";
    recorder.heard(callId, joined(pcm(1_000, true), pcm(300, false)), true, 1_300, {
      text: "One",
      turn: false,
    });
    recorder.heard(callId, joined(pcm(1_000, true), pcm(1_500, false)), false, 3_800, {
      text: "two.",
      turn: true,
    });
    recorder.tap({ callId, at: 3_000, source: "space", utteranceIds: ["p1"] }, 3_100);
    await recorder.flush(callId);
    const log = NodeFS.readFileSync(NodePath.join(dir, callId, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; pieceSeqs?: Array<number> });
    assert.deepStrictEqual(log.find((event) => event.type === "tap")?.pieceSeqs, [1, 2]);
    await recorder.finish(record(callId, "local", 0));
    const timeline = readTimeline(callId);
    assert.deepStrictEqual(timeline.taps, [{ atMs: 3_100, source: "space" }]);
    assert.deepStrictEqual(
      timeline.pauses.map((entry) => [entry.label, entry.labelSource]),
      [
        ["keep-listening", "tap"],
        ["reply-now", "tap"],
      ],
    );
  });

  it("prunes the oldest finished calls past the cap, never a live one", async () => {
    const recorder = makeCallAudioRecorder({
      dir,
      enabled: () => true,
      now: () => 0,
      capBytes: 30_000,
    });
    // Each finished call is about 12 KB: 1 s of tone as FLAC, plus its timeline.
    for (const [index, callId] of ["local-5-1", "local-5-2", "local-5-3"].entries()) {
      recorder.heard(callId, pcm(1_000, true), false, 1_000 + index, { text: "Hi.", turn: true });
      await recorder.finish(record(callId, "local", 0));
      // Finished long ago, oldest first.
      const stamp = 1_700_000_000 + index * 60;
      NodeFS.utimesSync(NodePath.join(dir, callId, "timeline.json"), stamp, stamp);
    }
    recorder.heard("local-5-live", pcm(3_000, true), false, 5_000, { text: "Hi.", turn: true });
    await recorder.flush("local-5-live");
    NodeFS.mkdirSync(NodePath.join(dir, "models"));
    recorder.heard("local-5-4", pcm(1_000, true), false, 9_000, { text: "Hi.", turn: true });
    await recorder.finish(record("local-5-4", "local", 0));
    const left = NodeFS.readdirSync(dir).sort();
    assert.deepStrictEqual(left, ["local-5-3", "local-5-4", "local-5-live", "models"]);
    const finished = left.filter((name) => name.startsWith("local-5-") && name !== "local-5-live");
    const size = finished
      .flatMap((name) =>
        NodeFS.readdirSync(NodePath.join(dir, name)).map((file) => NodePath.join(dir, name, file)),
      )
      .reduce((sum, file) => sum + NodeFS.statSync(file).size, 0);
    assert.isAtMost(size, 30_000);
  });

  it("finishes a call a server stop left half-written", async () => {
    const first = makeCallAudioRecorder({ dir, enabled: () => true, now: () => 0 });
    first.heard("local-6-1", joined(pcm(1_000, true), pcm(1_500, false)), false, 2_500, {
      text: "Hi.",
      turn: true,
    });
    await first.flush("local-6-1");
    // The server restarts; the next call's first sound finishes the orphan.
    const second = makeCallAudioRecorder({ dir, enabled: () => true, now: () => 0 });
    second.heard("local-6-2", pcm(1_000, true), false, 9_000, { text: "Hi.", turn: true });
    await second.finish(record("local-6-2", "local", 0));
    assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(dir, "local-6-1")).sort(), [
      "audio.flac",
      "timeline.json",
    ]);
  });

  it("refuses call ids that would leave its folder", async () => {
    const recorder = makeCallAudioRecorder({ dir, enabled: () => true, now: () => 0 });
    recorder.heard("../escape", pcm(1_000, true), false, 1_000, { text: "Hi.", turn: true });
    assert.isFalse(recorder.keeping("../escape"));
  });
});

import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import {
  SPEAKER_LOCK_THRESHOLDS,
  type SpeakerLockSensitivity,
} from "@t3tools/shared/personal/voiceSettings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  averageEmbeddings,
  cosineSimilarity,
  decodeAudioToFloat32,
  extractKaldiFbank,
  l2Normalize,
  SPEAKER_SAMPLE_RATE,
  type SpeakerEmbedder,
} from "./speakerEmbedding.ts";
import { makeVoiceprintService } from "./voiceprint.ts";

/** Builds a synthetic 16 kHz mono Float32 PCM buffer of `seconds` duration with a constant sine. */
function makePcmBytes(seconds: number, freqHz = 220, amplitude = 0.2): Uint8Array {
  const count = Math.round(seconds * SPEAKER_SAMPLE_RATE);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    samples[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / SPEAKER_SAMPLE_RATE);
  }
  return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
}

/** Builds a standard 16 kHz 16-bit mono PCM WAV buffer. */
function makeWavBytes(seconds: number, freqHz = 300): Uint8Array {
  const count = Math.round(seconds * SPEAKER_SAMPLE_RATE);
  const dataBytes = count * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SPEAKER_SAMPLE_RATE, true);
  view.setUint32(28, SPEAKER_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < count; i++) {
    const s = 0.25 * Math.sin((2 * Math.PI * freqHz * i) / SPEAKER_SAMPLE_RATE);
    view.setInt16(44 + i * 2, Math.round(s * 32767), true);
  }
  return new Uint8Array(buf);
}

const WILLIAM_VEC = l2Normalize([1, 0, 0, 0]);
const SIMILAR_VEC = l2Normalize([0.55, 0.835, 0, 0]); // cosine ~0.55 with WILLIAM_VEC
const KID_VEC = l2Normalize([0.1, 0.995, 0, 0]); // cosine ~0.10 with WILLIAM_VEC

function makeFakeEmbedder(options: {
  readonly ready?: boolean;
  readonly failEmbed?: string;
  readonly vectorFor?: (pcm: Float32Array) => ReadonlyArray<number>;
}): SpeakerEmbedder {
  return {
    modelId: "test-campp",
    isModelReady: async () => options.ready ?? true,
    ensureModel: async () => {},
    embed: async (pcm) => {
      if (options.failEmbed !== undefined) throw new Error(options.failEmbed);
      return options.vectorFor ? options.vectorFor(pcm) : WILLIAM_VEC;
    },
    dispose: async () => {},
  };
}

describe("speaker embedding helpers", () => {
  it("computes cosine similarity and averages L2-normalized embeddings", () => {
    const a = l2Normalize([3, 4, 0]);
    const b = l2Normalize([3, 4, 0]);
    const c = l2Normalize([0, 0, 5]);
    assert.isAbove(cosineSimilarity(a, b), 0.9999);
    assert.strictEqual(cosineSimilarity(a, c), 0);

    const avg = averageEmbeddings([
      [10, 0, 0],
      [0, 1, 0],
    ]);
    // Both inputs are L2-normalized before averaging, so the centroid is at 45 degrees.
    assert.closeTo(avg[0]!, Math.SQRT1_2, 1e-6);
    assert.closeTo(avg[1]!, Math.SQRT1_2, 1e-6);
  });

  it("decodes both 16-bit WAV and raw Float32 PCM and extracts 80-bin Kaldi fbank", () => {
    const wav = makeWavBytes(1.0);
    const decodedWav = decodeAudioToFloat32(wav);
    assert.strictEqual(decodedWav.length, SPEAKER_SAMPLE_RATE);

    const raw = makePcmBytes(1.0);
    const decodedRaw = decodeAudioToFloat32(raw);
    assert.strictEqual(decodedRaw.length, SPEAKER_SAMPLE_RATE);

    const { data, numFrames } = extractKaldiFbank(decodedRaw);
    assert.strictEqual(numFrames, 98);
    assert.strictEqual(data.length, 98 * 80);
    assert.isTrue(Number.isFinite(data[0]!));
  });
});

describe("voiceprint service", () => {
  const withTempDir = <A, E>(
    fn: (dir: string) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectory({ prefix: "t3-voiceprint-test-" });
      return yield* fn(dir).pipe(
        Effect.ensuring(fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)),
      );
    }).pipe(Effect.provide(NodeServices.layer));

  it.effect("enrolls, persists across restarts, and clears voiceprint cleanly", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const filePath = path.join(dir, "voiceprint.json");
        const settings = {
          speakerLock: true,
          speakerLockSensitivity: "balanced" as SpeakerLockSensitivity,
        };
        const embedder = makeFakeEmbedder({ vectorFor: () => WILLIAM_VEC });

        const service = yield* makeVoiceprintService({
          filePath,
          embedder,
          getSettings: () => settings,
          fs,
          path,
        });

        const initial = yield* service.status();
        assert.isFalse(initial.enrolled);
        assert.strictEqual(initial.sampleCount, 0);
        assert.strictEqual(initial.threshold, SPEAKER_LOCK_THRESHOLDS.balanced);

        // Enroll with a 12 s clip (split into 3 x 4 s chunks).
        const enrolled = yield* service.enroll([makePcmBytes(12)]);
        assert.isTrue(enrolled.enrolled);
        assert.strictEqual(enrolled.sampleCount, 3);
        assert.isTrue(yield* fs.exists(filePath));

        // A new service instance reads the persisted voiceprint from disk.
        const reloaded = yield* makeVoiceprintService({
          filePath,
          embedder,
          getSettings: () => settings,
          fs,
          path,
        });
        const reloadedStatus = yield* reloaded.status();
        assert.isTrue(reloadedStatus.enrolled);
        assert.strictEqual(reloadedStatus.sampleCount, 3);

        // Clear removes the persisted file and resets status.
        const cleared = yield* reloaded.clear();
        assert.isFalse(cleared.enrolled);
        assert.strictEqual(cleared.sampleCount, 0);
        assert.isFalse(yield* fs.exists(filePath));
      }),
    ),
  );

  it.effect(
    "scores utterances against threshold presets, fails open on short audio and errors",
    () =>
      withTempDir((dir) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const filePath = path.join(dir, "voiceprint.json");
          let sensitivity: SpeakerLockSensitivity = "balanced";
          let speakerLock = true;
          let currentVec: ReadonlyArray<number> = WILLIAM_VEC;
          let failEmbed: string | undefined;

          const embedder = makeFakeEmbedder({
            vectorFor: () => {
              if (failEmbed !== undefined) throw new Error(failEmbed);
              return currentVec;
            },
          });
          const service = yield* makeVoiceprintService({
            filePath,
            embedder,
            getSettings: () => ({ speakerLock, speakerLockSensitivity: sensitivity }),
            fs,
            path,
          });

          // Before enrollment: disabled.
          assert.deepStrictEqual(yield* service.verify(makePcmBytes(2)), { outcome: "disabled" });

          // Enroll William.
          yield* service.enroll([makeWavBytes(4)]);

          // When speakerLock is OFF: disabled.
          speakerLock = false;
          assert.deepStrictEqual(yield* service.verify(makePcmBytes(2)), { outcome: "disabled" });
          speakerLock = true;

          // Very short utterance (< 0.5 s): fail open.
          const shortResult = yield* service.verify(makePcmBytes(0.3));
          assert.strictEqual(shortResult.outcome, "short-utterance");

          // Matching speaker passes.
          currentVec = WILLIAM_VEC;
          const matched = yield* service.verify(makePcmBytes(2));
          assert.strictEqual(matched.outcome, "matched");

          // Different speaker (kid, ~0.10 cosine) is rejected at balanced (0.50).
          currentVec = KID_VEC;
          const rejected = yield* service.verify(makePcmBytes(2));
          assert.strictEqual(rejected.outcome, "other-speaker");

          // Borderline speaker (~0.55 cosine): passes at relaxed (0.40) and balanced (0.50), rejected at strict (0.60).
          currentVec = SIMILAR_VEC;
          sensitivity = "relaxed";
          assert.strictEqual((yield* service.verify(makePcmBytes(2))).outcome, "matched");
          sensitivity = "balanced";
          assert.strictEqual((yield* service.verify(makePcmBytes(2))).outcome, "matched");
          sensitivity = "strict";
          assert.strictEqual((yield* service.verify(makePcmBytes(2))).outcome, "other-speaker");

          // Verifier failure: fails open with outcome "unavailable".
          failEmbed = "ONNX session crashed";
          const unavailable = yield* service.verify(makePcmBytes(2));
          assert.strictEqual(unavailable.outcome, "unavailable");
        }),
      ),
  );
});

import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  SPEAKER_LOCK_THRESHOLDS,
  VOICEPRINT_ENROLL_ROUTE,
  VOICEPRINT_ROUTE,
  type SpeakerLockSensitivity,
  type VoiceprintStatus,
} from "@t3tools/shared/personal/voiceSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { authenticateRawRouteWithScope } from "../../http.ts";
import {
  averageEmbeddings,
  cosineSimilarity,
  decodeAudioToFloat32,
  l2Normalize,
  SPEAKER_SAMPLE_RATE,
  splitEnrollmentChunks,
  type SpeakerEmbedder,
} from "./speakerEmbedding.ts";

/**
 * Local voiceprint storage and speaker verification (`<stateDir>/personal/voiceprint.json`).
 * Keeps William's enrolled speaker embedding strictly on this Mac and gates local voice call
 * utterances when `speakerLock` is enabled. Short utterances (< 0.5 s) and runtime/model
 * failures always fail open so calls never break.
 */

/** Utterances shorter than this fail open: too little speech for a reliable voiceprint score. */
export const MIN_VERIFY_SECONDS = 0.5;
const MIN_VERIFY_SAMPLES = Math.round(MIN_VERIFY_SECONDS * SPEAKER_SAMPLE_RATE);

export interface StoredVoiceprint {
  readonly version: 1;
  readonly model: string;
  readonly sampleCount: number;
  readonly embedding: ReadonlyArray<number>;
  readonly updatedAt: string;
}

export type SpeakerVerifyResult =
  | { readonly outcome: "disabled" }
  | { readonly outcome: "short-utterance"; readonly durationSec: number }
  | { readonly outcome: "unavailable"; readonly reason: string }
  | { readonly outcome: "matched"; readonly score: number; readonly threshold: number }
  | { readonly outcome: "other-speaker"; readonly score: number; readonly threshold: number };

export interface VoiceprintService {
  readonly status: () => Effect.Effect<VoiceprintStatus>;
  readonly enroll: (
    clips: ReadonlyArray<Uint8Array>,
  ) => Effect.Effect<VoiceprintStatus, { readonly message: string }>;
  readonly clear: () => Effect.Effect<VoiceprintStatus>;
  readonly verify: (pcm: Uint8Array) => Effect.Effect<SpeakerVerifyResult>;
}

const StoredVoiceprintSchema = Schema.Struct({
  version: Schema.Literal(1),
  model: Schema.String,
  sampleCount: Schema.Number,
  embedding: Schema.Array(Schema.Number),
  updatedAt: Schema.String,
});

const StoredVoiceprintJson = Schema.fromJsonString(StoredVoiceprintSchema);
const decodeStored = Schema.decodeUnknownEffect(StoredVoiceprintJson);
const encodeStored = Schema.encodeEffect(StoredVoiceprintJson);

const EnrollBody = Schema.Struct({
  /** Single base64-encoded 16 kHz PCM or WAV clip (~10–15 s). */
  audio: Schema.optional(Schema.String),
  /** Multiple base64-encoded 16 kHz PCM or WAV clips. */
  clips: Schema.optional(Schema.Array(Schema.String)),
});

export interface VoiceprintDeps {
  readonly filePath: string;
  readonly embedder: SpeakerEmbedder;
  readonly getSettings: () => {
    readonly speakerLock: boolean;
    readonly speakerLockSensitivity: SpeakerLockSensitivity;
  };
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
}

export const makeVoiceprintService = Effect.fn("Voiceprint.make")(function* (deps: VoiceprintDeps) {
  let stored: StoredVoiceprint | null = yield* deps.fs.readFileString(deps.filePath).pipe(
    Effect.flatMap(decodeStored),
    Effect.map((vp): StoredVoiceprint | null =>
      vp.embedding.length > 0 ? { ...vp, embedding: l2Normalize(vp.embedding) } : null,
    ),
    Effect.orElseSucceed(() => null),
  );

  const buildStatus = Effect.fn("Voiceprint.status")(
    function* (): Effect.fn.Return<VoiceprintStatus> {
      const { speakerLockSensitivity } = deps.getSettings();
      const threshold = SPEAKER_LOCK_THRESHOLDS[speakerLockSensitivity];
      const modelReady = yield* Effect.promise(() => deps.embedder.isModelReady()).pipe(
        Effect.orElseSucceed(() => false),
      );
      return {
        enrolled: stored !== null,
        sampleCount: stored?.sampleCount ?? 0,
        modelReady,
        threshold,
        sensitivity: speakerLockSensitivity,
        ...(stored === null ? {} : { updatedAt: stored.updatedAt }),
      };
    },
  );

  const saveStored = (next: StoredVoiceprint) =>
    encodeStored(next).pipe(
      Effect.flatMap((contents) =>
        writeFileStringAtomically({ filePath: deps.filePath, contents: `${contents}\n` }),
      ),
      Effect.provideService(FileSystem.FileSystem, deps.fs),
      Effect.provideService(Path.Path, deps.path),
      Effect.mapError((cause) => ({
        message: `Could not save voiceprint: ${String(cause)}`,
      })),
    );

  const enroll = Effect.fn("Voiceprint.enroll")(function* (
    clips: ReadonlyArray<Uint8Array>,
  ): Effect.fn.Return<VoiceprintStatus, { readonly message: string }> {
    if (clips.length === 0) {
      return yield* Effect.fail({ message: "No enrollment audio was provided." });
    }
    yield* Effect.tryPromise({
      try: () => deps.embedder.ensureModel(),
      catch: (error) => ({
        message:
          error instanceof Error ? error.message : "Could not prepare speaker verification model.",
      }),
    });

    const segments: Array<Float32Array> = [];
    for (const clip of clips) {
      const pcm = decodeAudioToFloat32(clip);
      if (pcm.length < MIN_VERIFY_SAMPLES) continue;
      for (const chunk of splitEnrollmentChunks(pcm)) {
        segments.push(chunk);
      }
    }
    if (segments.length === 0) {
      return yield* Effect.fail({
        message: "Recording was too short. Please speak for a few seconds and try again.",
      });
    }

    const embeddings: Array<ReadonlyArray<number>> = [];
    for (const segment of segments) {
      const emb = yield* Effect.tryPromise({
        try: () => deps.embedder.embed(segment),
        catch: (error) => ({
          message: error instanceof Error ? error.message : "Could not extract speaker embedding.",
        }),
      });
      embeddings.push(emb);
    }

    const centroid = averageEmbeddings(embeddings);
    if (centroid.length === 0) {
      return yield* Effect.fail({ message: "Could not compute voiceprint embedding." });
    }

    const next: StoredVoiceprint = {
      version: 1,
      model: deps.embedder.modelId,
      sampleCount: embeddings.length,
      embedding: centroid,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    };
    yield* saveStored(next);
    stored = next;
    return yield* buildStatus();
  });

  const clear = Effect.fn("Voiceprint.clear")(function* (): Effect.fn.Return<VoiceprintStatus> {
    stored = null;
    yield* deps.fs.remove(deps.filePath, { force: true }).pipe(Effect.ignore);
    return yield* buildStatus();
  });

  const verify = Effect.fn("Voiceprint.verify")(function* (
    pcmBytes: Uint8Array,
  ): Effect.fn.Return<SpeakerVerifyResult> {
    const { speakerLock, speakerLockSensitivity } = deps.getSettings();
    if (!speakerLock || stored === null) {
      return { outcome: "disabled" } as const;
    }
    const pcm = decodeAudioToFloat32(pcmBytes);
    const durationSec = pcm.length / SPEAKER_SAMPLE_RATE;
    if (pcm.length < MIN_VERIFY_SAMPLES) {
      return { outcome: "short-utterance", durationSec } as const;
    }
    const threshold = SPEAKER_LOCK_THRESHOLDS[speakerLockSensitivity];
    const embedded = yield* Effect.tryPromise({
      try: () => deps.embedder.embed(pcm),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(Effect.result);
    if (embedded._tag === "Failure") {
      return { outcome: "unavailable", reason: embedded.failure } as const;
    }
    const score = cosineSimilarity(stored.embedding, embedded.success);
    return score >= threshold
      ? ({ outcome: "matched", score, threshold } as const)
      : ({ outcome: "other-speaker", score, threshold } as const);
  });

  const service: VoiceprintService = {
    status: buildStatus,
    enroll,
    clear,
    verify,
  };
  return service;
});

export const voiceprintRoutes = (service: VoiceprintService) =>
  Layer.mergeAll(
    HttpRouter.add(
      "GET",
      VOICEPRINT_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
        return HttpServerResponse.jsonUnsafe(yield* service.status());
      }),
    ),
    HttpRouter.add(
      "POST",
      VOICEPRINT_ENROLL_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(EnrollBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const encoded = [
          ...(body.value.audio !== undefined ? [body.value.audio] : []),
          ...(body.value.clips ?? []),
        ].filter((item) => item.trim() !== "");
        if (encoded.length === 0) return HttpServerResponse.text("Bad Request", { status: 400 });
        const clips = encoded.map((b64) => Uint8Array.from(Buffer.from(b64, "base64")));
        const result = yield* service.enroll(clips).pipe(Effect.result);
        if (result._tag === "Failure") {
          return HttpServerResponse.jsonUnsafe({ error: result.failure.message }, { status: 422 });
        }
        return HttpServerResponse.jsonUnsafe(result.success);
      }),
    ),
    HttpRouter.add(
      "DELETE",
      VOICEPRINT_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        return HttpServerResponse.jsonUnsafe(yield* service.clear());
      }),
    ),
  );

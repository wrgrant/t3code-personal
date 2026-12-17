import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { readTurnTap, VOICE_TURN_TAP_ROUTE } from "@t3tools/shared/personal/voiceCall";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { authenticateRawRouteWithScope } from "../../../http.ts";
import type { CallAudioRecorder } from "./callAudio.ts";

/** A Codex call's mic, streamed by the desktop in a few seconds at a time: 16 kHz Float32, base64. */
export const VOICE_LAB_AUDIO_ROUTE = "/api/personal/voice/lab/audio";

const AudioBody = Schema.Struct({ callId: Schema.String, pcm: Schema.String });

/** Only a live call's audio and taps are kept, so no route makes folders for made-up ids. */
export const labRoutes = (
  recorder: CallAudioRecorder,
  isLive: (callId: string) => Effect.Effect<boolean>,
) =>
  Layer.mergeAll(
    HttpRouter.add(
      "POST",
      VOICE_LAB_AUDIO_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const receivedAt = yield* Clock.currentTimeMillis;
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(AudioBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        if (!(yield* isLive(body.value.callId)))
          return HttpServerResponse.text("Not Found", { status: 404 });
        const bytes = Uint8Array.from(Buffer.from(body.value.pcm, "base64"));
        const pcm = new Float32Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 4));
        recorder.clientAudio(body.value.callId, pcm, receivedAt);
        return HttpServerResponse.jsonUnsafe({ kept: recorder.keeping(body.value.callId) });
      }),
    ),
    HttpRouter.add(
      "POST",
      VOICE_TURN_TAP_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const receivedAt = yield* Clock.currentTimeMillis;
        const request = yield* HttpServerRequest.HttpServerRequest;
        const raw = yield* request.json.pipe(Effect.option);
        const tap = raw._tag === "None" ? null : readTurnTap(raw.value);
        if (tap === null) return HttpServerResponse.text("Bad Request", { status: 400 });
        if (!(yield* isLive(tap.callId)))
          return HttpServerResponse.text("Not Found", { status: 404 });
        recorder.tap(tap, receivedAt);
        return HttpServerResponse.jsonUnsafe({ kept: recorder.keeping(tap.callId) });
      }),
    ),
  );

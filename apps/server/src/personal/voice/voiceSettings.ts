import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  readVoiceSettings,
  VOICE_SETTINGS_ROUTE,
  type VoiceSettings,
} from "@t3tools/shared/personal/voiceSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../../config.ts";
import { authenticateRawRouteWithScope } from "../../http.ts";

const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownEffect(Json);
const encodeJson = Schema.encodeEffect(Json);

let latest: VoiceSettings = readVoiceSettings(undefined);
/** The shared voice settings as last read or saved; the defaults until the routes load them. */
export const current = (): VoiceSettings => latest;

/**
 * The call's engine and pause, kept in `<stateDir>/personal/voice-settings.json` so Settings ›
 * Personal on the desktop and on the phone read and write one copy. A missing file is the defaults.
 */
export const routes = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(config.stateDir, "personal", "voice-settings.json");
    let settings: VoiceSettings = yield* fs.readFileString(filePath).pipe(
      Effect.flatMap(decodeJson),
      Effect.map((raw) => readVoiceSettings(raw)),
      Effect.orElseSucceed(() => readVoiceSettings(undefined)),
    );
    latest = settings;
    const save = Effect.suspend(() => encodeJson(settings)).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catchCause((cause) =>
        Effect.logWarning("Voice settings could not be saved", { cause }),
      ),
    );
    return Layer.mergeAll(
      HttpRouter.add(
        "GET",
        VOICE_SETTINGS_ROUTE,
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
          return HttpServerResponse.jsonUnsafe(settings);
        }),
      ),
      HttpRouter.add(
        "POST",
        VOICE_SETTINGS_ROUTE,
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const body = yield* request.json.pipe(Effect.option);
          if (body._tag === "None" || typeof body.value !== "object" || body.value === null)
            return HttpServerResponse.text("Bad Request", { status: 400 });
          settings = {
            ...readVoiceSettings(body.value, settings),
            updatedAt: DateTime.formatIso(yield* DateTime.now),
          };
          latest = settings;
          yield* save;
          return HttpServerResponse.jsonUnsafe(settings);
        }),
      ),
    );
  }),
);

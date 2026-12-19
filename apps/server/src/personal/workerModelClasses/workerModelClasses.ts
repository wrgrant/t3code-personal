import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  DEFAULT_WORKER_MODEL_CLASSES_CONFIG,
  readWorkerModelClassesConfig,
  WORKER_MODEL_CLASSES_ROUTE,
  type WorkerModelClassesConfig,
} from "@t3tools/shared/personal/workerModelClasses";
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

let latest: WorkerModelClassesConfig = DEFAULT_WORKER_MODEL_CLASSES_CONFIG;

/** The worker model classes config as last read or saved; defaults until routes load it. */
export const current = (): WorkerModelClassesConfig => latest;

/** Test helper to override the in-memory worker model classes config. */
export const setCurrentForTest = (config: WorkerModelClassesConfig): void => {
  latest = config;
};

/** Test helper to restore the default in-memory worker model classes config. */
export const resetForTest = (): void => {
  latest = DEFAULT_WORKER_MODEL_CLASSES_CONFIG;
};

/**
 * Persists worker model classes (`fast` / `standard` / `heavy`) in
 * `<stateDir>/personal/worker-model-classes.json` and serves `GET` / `POST` on
 * `/api/personal/worker-model-classes`.
 */
export const routes = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(config.stateDir, "personal", "worker-model-classes.json");
    let settings: WorkerModelClassesConfig = yield* fs.readFileString(filePath).pipe(
      Effect.flatMap(decodeJson),
      Effect.map((raw) => readWorkerModelClassesConfig(raw)),
      Effect.orElseSucceed(() => DEFAULT_WORKER_MODEL_CLASSES_CONFIG),
    );
    latest = settings;
    const save = Effect.suspend(() => encodeJson(settings)).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catchCause((cause) =>
        Effect.logWarning("Worker model classes config could not be saved", { cause }),
      ),
    );
    return Layer.mergeAll(
      HttpRouter.add(
        "GET",
        WORKER_MODEL_CLASSES_ROUTE,
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
          return HttpServerResponse.jsonUnsafe(settings);
        }),
      ),
      HttpRouter.add(
        "POST",
        WORKER_MODEL_CLASSES_ROUTE,
        Effect.gen(function* () {
          yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const body = yield* request.json.pipe(Effect.option);
          if (body._tag === "None" || typeof body.value !== "object" || body.value === null) {
            return HttpServerResponse.text("Bad Request", { status: 400 });
          }
          const payload = body.value as { readonly reset?: unknown };
          const updatedAt = DateTime.formatIso(yield* DateTime.now);
          settings =
            payload.reset === true
              ? { ...DEFAULT_WORKER_MODEL_CLASSES_CONFIG, updatedAt }
              : {
                  ...readWorkerModelClassesConfig(body.value, settings),
                  updatedAt,
                };
          latest = settings;
          yield* save;
          return HttpServerResponse.jsonUnsafe(settings);
        }),
      ),
    );
  }),
);

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ThreadId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../../config.ts";
import { authenticateRawRouteWithScope } from "../../http.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { requireSettingsSecret } from "../../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { shellIsRunning } from "../settleWhenDone.ts";
import { makeVoiceBroker, VOICE_ENGINES, type VoiceBroker, type VoiceCallError } from "./broker.ts";
import { makeCodexEngine } from "./codexEngine.ts";
import { makeGptLiveEngine, VoiceEngineError } from "./engine.ts";
import { CodexInstallation } from "../../provider/CodexInstallation.ts";
import { initialRelayState, type RelayState } from "./relay.ts";

/**
 * Voice call mode's server: the broker with real dependencies and its routes. The OpenAI key is
 * the speech key already kept in the server's settings secret store (Settings › Speech, OpenAI);
 * it is read here, per call, and never sent to the renderer.
 */
const CALL_ROUTE = "/api/personal/voice/call";
const HANGUP_ROUTE = "/api/personal/voice/hangup";

const StartBody = Schema.Struct({
  threadId: Schema.String,
  sdp: Schema.String,
  engine: Schema.optional(Schema.Literals(VOICE_ENGINES)),
});
const HangupBody = Schema.Struct({ callId: Schema.String });

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recordDir = path.join(config.stateDir, "personal", "voice-calls");

  const apiKey = settings.getSettings.pipe(
    Effect.flatMap(({ cloudSpeechCredentials }) =>
      cloudSpeechCredentials.openai === ""
        ? Effect.succeed(null)
        : requireSettingsSecret(resolver, cloudSpeechCredentials.openai),
    ),
    Effect.map((key) => (typeof key === "string" && key.trim() !== "" ? key.trim() : null)),
    Effect.orElseSucceed(() => null),
  );

  const initialRelay = (threadId: string) =>
    projections.getThreadShell(ThreadId.make(threadId)).pipe(
      Effect.orElseSucceed(() => null),
      Effect.map((shell): RelayState | null => {
        if (shell === null || shell.deletedAt !== null) return null;
        const request = shell.pendingRuntimeRequest;
        const approval =
          request !== null && request.kind !== "user_input" && request.kind !== "auth_refresh";
        return {
          ...initialRelayState,
          activeRunId: shellIsRunning(shell) ? shell.latestRunId : null,
          pending: approval
            ? { kind: "approval", requestId: request.id, prompt: "a request in this thread" }
            : null,
        };
      }),
    );

  const http = yield* HttpClient.HttpClient;
  const codex = yield* CodexInstallation;
  return makeVoiceBroker({
    engines: {
      codex: makeCodexEngine(
        codex.resolve().pipe(
          Effect.map((executable) => executable.executablePath),
          Effect.mapError(
            (cause) => new VoiceEngineError({ message: `Codex isn't installed: ${cause.message}` }),
          ),
        ),
      ),
      openai: makeGptLiveEngine(http),
    },
    apiKey,
    initialRelay,
    threadEvents: engine.streamDomainEvents.pipe(
      Stream.catchCause((cause) =>
        Stream.fromEffect(Effect.logWarning("Voice call lost the thread's events", { cause })).pipe(
          Stream.drain,
        ),
      ),
    ),
    dispatch: (command) =>
      engine.dispatch(command).pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("Voice call command refused", {
            commandId: command.commandId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
    saveRecord: (snapshot) =>
      writeFileStringAtomically({
        filePath: path.join(recordDir, `${snapshot.callId}.json`),
        contents: `${JSON.stringify(snapshot, null, 2)}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.catchCause((cause) => Effect.logWarning("Voice call record not saved", { cause })),
      ),
  });
});

const failure = (error: VoiceCallError) => {
  switch (error.reason) {
    case "no-thread":
      return HttpServerResponse.jsonUnsafe({ error: "No such thread." }, { status: 404 });
    case "no-key":
      return HttpServerResponse.jsonUnsafe(
        { error: "Add an OpenAI key in Settings › Speech to make calls." },
        { status: 412 },
      );
    case "no-engine":
      return HttpServerResponse.jsonUnsafe(
        { error: "That voice engine doesn't run on the server." },
        { status: 400 },
      );
    case "busy":
      return HttpServerResponse.jsonUnsafe(
        { error: "A call is already running." },
        { status: 409 },
      );
    case "engine":
      return HttpServerResponse.jsonUnsafe({ error: error.message }, { status: 502 });
  }
};

const routes = (broker: VoiceBroker) =>
  Layer.mergeAll(
    HttpRouter.add(
      "POST",
      CALL_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(StartBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const started = yield* broker
          .start(body.value.threadId, body.value.sdp, body.value.engine)
          .pipe(Effect.result);
        if (started._tag === "Failure") return failure(started.failure);
        return HttpServerResponse.jsonUnsafe({
          callId: started.success.callId,
          sdp: started.success.sdpAnswer,
        });
      }),
    ),
    HttpRouter.add(
      "GET",
      CALL_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const callId = new URL(request.url, "http://local").searchParams.get("callId") ?? "";
        const snapshot = yield* broker.get(callId);
        return snapshot === null
          ? HttpServerResponse.text("Not Found", { status: 404 })
          : HttpServerResponse.jsonUnsafe(snapshot);
      }),
    ),
    HttpRouter.add(
      "POST",
      HANGUP_ROUTE,
      Effect.gen(function* () {
        yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(HangupBody)),
          Effect.option,
        );
        if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
        const known = yield* broker.hangup(body.value.callId);
        return HttpServerResponse.jsonUnsafe({ ended: known });
      }),
    ),
  );

/** The broker and its routes; a server shutdown hangs up a running call. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const broker = yield* make;
    yield* Effect.addFinalizer(() => broker.hangupAll);
    return routes(broker);
  }),
).pipe(Layer.provide(ProjectionStore.layer));

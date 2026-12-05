import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";

/** The web client's "Settle when this run finishes" arms a thread here; it survives restarts. */
const SETTLE_WHEN_DONE_ROUTE = "/api/personal/settle-when-done";

type ShellFields = Pick<
  OrchestrationV2ThreadShell,
  | "status"
  | "activityRunStatus"
  | "latestRunId"
  | "pendingRuntimeRequest"
  | "pendingGuestMessageCount"
  | "pendingBackgroundTasks"
  | "blockedOnThreadWait"
  | "settledOverride"
>;

const RUNNING = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** Whether the thread is at work, read the way its sidebar row reads it. */
export function shellIsRunning(shell: ShellFields): boolean {
  if (
    backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) &&
    shell.status !== "failed"
  )
    return true;
  if (shell.blockedOnThreadWait === true) return true;
  return RUNNING.has(shell.activityRunStatus ?? shell.status);
}

function needsYou(shell: ShellFields): boolean {
  const request = shell.pendingRuntimeRequest;
  return (
    (request !== null && request.kind !== "auth_refresh") ||
    (shell.pendingGuestMessageCount ?? 0) > 0
  );
}

/**
 * What an armed thread does next: keep waiting, settle, or let go because it needs you. Only a run
 * that completed with nothing pending settles; a question, approval, failure or stop lets go, and
 * so does a thread the owner already settled.
 */
export function settleDecision(
  shell: ShellFields | null,
  sawRun: boolean,
): "wait" | "settle" | "release" {
  if (shell === null) return "release";
  if (shell.settledOverride === "settled") return "release";
  if (needsYou(shell)) return sawRun ? "release" : "wait";
  if (shellIsRunning(shell) || !sawRun) return "wait";
  // The shell reads "idle" once the latest run completed.
  const latest = shell.latestRunId === null ? null : shell.status;
  return latest === "idle" || latest === "completed" ? "settle" : "release";
}

const ArmingsFile = Schema.Struct({
  armed: Schema.Record(Schema.String, Schema.Struct({ sawRun: Schema.Boolean })),
});
type Armings = Record<string, { sawRun: boolean }>;
const ArmingsJson = Schema.fromJsonString(ArmingsFile);
const decodeArmings = Schema.decodeUnknownEffect(ArmingsJson);
const encodeArmings = Schema.encodeEffect(ArmingsJson);

/** Armed threads in a small JSON file beside, not inside, T3's database. */
export const makeArmingsFile = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let armed: Armings = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeArmings),
    Effect.map((file): Armings => ({ ...file.armed })),
    // A missing or unreadable file starts empty.
    Effect.orElseSucceed((): Armings => ({})),
  );
  const save = Effect.suspend(() => encodeArmings({ armed })).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.catchCause((cause) =>
      Effect.logWarning("Settle when done could not save its armed threads", { cause }),
    ),
  );
  return {
    list: (): Armings => ({ ...armed }),
    get: (threadId: string) => armed[threadId],
    set: (threadId: string, entry: { sawRun: boolean }) =>
      Effect.suspend(() => {
        armed = { ...armed, [threadId]: entry };
        return save;
      }),
    remove: (threadId: string) =>
      Effect.suspend(() => {
        if (!(threadId in armed)) return Effect.void;
        const { [threadId]: _removed, ...rest } = armed;
        armed = rest;
        return save;
      }),
  };
});

export class SettleWhenDone extends Context.Service<
  SettleWhenDone,
  {
    readonly list: Effect.Effect<ReadonlyArray<string>>;
    readonly setArmed: (threadId: ThreadId, armed: boolean) => Effect.Effect<boolean>;
  }
>()("t3/personal/settleWhenDone") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const path = yield* Path.Path;
  const file = yield* makeArmingsFile(
    path.join(config.stateDir, "personal", "settle-when-done.json"),
  );

  const readShell = (threadId: ThreadId) =>
    projections.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));

  const evaluate = Effect.fnUntraced(function* (threadId: ThreadId) {
    const entry = file.get(threadId);
    if (entry === undefined) return;
    const shell = yield* readShell(threadId);
    if (shell !== null && !entry.sawRun && shellIsRunning(shell)) {
      yield* file.set(threadId, { sawRun: true });
    }
    const decision = settleDecision(shell, file.get(threadId)?.sawRun ?? false);
    if (decision === "wait") return;
    yield* file.remove(threadId);
    if (decision === "release" || shell === null) return;
    // The same command the client's settle sends.
    yield* engine
      .dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`server:settle-when-done:${threadId}:${shell.latestRunId}`),
        threadId,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Settle when done could not settle the thread", { threadId, cause }),
        ),
      );
  });

  const start = forkParked(
    Effect.gen(function* () {
      // A restart may have missed the run's end; check every armed thread once.
      for (const threadId of Object.keys(file.list())) yield* evaluate(ThreadId.make(threadId));
      yield* Stream.runForEach(engine.streamDomainEvents, (event) =>
        file.get(event.threadId) === undefined ? Effect.void : evaluate(event.threadId),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Settle when done event stream failed", { cause }),
      ),
    ),
  );

  const setArmed = Effect.fnUntraced(function* (threadId: ThreadId, armed: boolean) {
    if (!armed) {
      yield* file.remove(threadId);
      return false;
    }
    const shell = yield* readShell(threadId);
    yield* file.set(threadId, { sawRun: shell !== null && shellIsRunning(shell) });
    yield* evaluate(threadId);
    return true;
  });

  return {
    start,
    service: SettleWhenDone.of({
      list: Effect.sync(() => Object.keys(file.list())),
      setArmed,
    }),
  };
});

const SetArmedBody = Schema.Struct({ threadId: Schema.String, armed: Schema.Boolean });

const listRoute = (settle: SettleWhenDone["Service"]) =>
  HttpRouter.add(
    "GET",
    SETTLE_WHEN_DONE_ROUTE,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const threadIds = yield* settle.list;
      return HttpServerResponse.jsonUnsafe({ threadIds });
    }),
  );

const setRoute = (settle: SettleWhenDone["Service"]) =>
  HttpRouter.add(
    "POST",
    SETTLE_WHEN_DONE_ROUTE,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SetArmedBody)),
        Effect.option,
      );
      if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
      const armed = yield* settle.setArmed(ThreadId.make(body.value.threadId), body.value.armed);
      return HttpServerResponse.jsonUnsafe({ armed });
    }),
  );

const layerService = Layer.effect(
  SettleWhenDone,
  Effect.gen(function* () {
    const built = yield* make;
    yield* built.start;
    return built.service;
  }),
).pipe(Layer.provide(ProjectionStore.layer));

/** The watcher and its routes; mounted beside the server's other raw routes. */
// The routes close over the service, so request handlers never require it from the server's context.
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const settle = yield* SettleWhenDone;
    return Layer.mergeAll(listRoute(settle), setRoute(settle));
  }),
).pipe(Layer.provide(layerService));

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type OrchestrationV2DomainEvent,
  ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";

/** The web client's "Watch" marks a thread here; the mark survives restarts and windows. */
const WATCH_ROUTE = "/api/personal/watch";

/** A watch lasts until the thread is settled (by hand, by settle-when-done, or auto-settle) or gone. */
const CLEARING_EVENTS: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "thread.settled",
  "thread.archived",
  "thread.deleted",
]);

export function eventClearsWatch(event: Pick<OrchestrationV2DomainEvent, "type">): boolean {
  return CLEARING_EVENTS.has(event.type);
}

const WatchFile = Schema.Struct({ watched: Schema.Array(Schema.String) });
const WatchJson = Schema.fromJsonString(WatchFile);
const decodeWatch = Schema.decodeUnknownEffect(WatchJson);
const encodeWatch = Schema.encodeEffect(WatchJson);

/** Watched threads in a small JSON file beside, not inside, T3's database. */
export const makeWatchFile = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let watched: ReadonlySet<string> = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeWatch),
    Effect.map((file): ReadonlySet<string> => new Set(file.watched)),
    // A missing or unreadable file starts empty.
    Effect.orElseSucceed((): ReadonlySet<string> => new Set()),
  );
  const save = Effect.suspend(() => encodeWatch({ watched: [...watched] })).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.catchCause((cause) =>
      Effect.logWarning("Watch could not save its watched threads", { cause }),
    ),
  );
  const set = (threadId: string, on: boolean) =>
    Effect.suspend(() => {
      if (on === watched.has(threadId)) return Effect.void;
      const next = new Set(watched);
      if (on) next.add(threadId);
      else next.delete(threadId);
      watched = next;
      return save;
    });
  return {
    list: (): ReadonlyArray<string> => [...watched],
    has: (threadId: string) => watched.has(threadId),
    set,
    /** Drops the thread's watch when the event settles, archives or deletes it. */
    observe: (event: Pick<OrchestrationV2DomainEvent, "type" | "threadId">) =>
      eventClearsWatch(event) && watched.has(event.threadId)
        ? set(event.threadId, false)
        : Effect.void,
  };
});

export class Watch extends Context.Service<
  Watch,
  {
    readonly list: Effect.Effect<ReadonlyArray<string>>;
    readonly setWatched: (threadId: ThreadId, watched: boolean) => Effect.Effect<boolean>;
  }
>()("t3/personal/watch") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const path = yield* Path.Path;
  const file = yield* makeWatchFile(path.join(config.stateDir, "personal", "watched-threads.json"));

  const start = forkParked(
    Effect.gen(function* () {
      // A thread settled or deleted while the stream was down loses its watch now.
      for (const threadId of file.list()) {
        const shell = yield* projections
          .getThreadShell(ThreadId.make(threadId))
          .pipe(Effect.orElseSucceed(() => null));
        if (shell === null || shell.settledOverride === "settled") {
          yield* file.set(threadId, false);
        }
      }
      yield* Stream.runForEach(engine.streamDomainEvents, file.observe);
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Watch event stream failed", { cause })),
    ),
  );

  return {
    start,
    service: Watch.of({
      list: Effect.sync(file.list),
      setWatched: Effect.fn("Watch.setWatched")(function* (threadId, watched) {
        yield* file.set(threadId, watched);
        return watched;
      }),
    }),
  };
});

const SetWatchedBody = Schema.Struct({ threadId: Schema.String, watched: Schema.Boolean });

const listRoute = (watch: Watch["Service"]) =>
  HttpRouter.add(
    "GET",
    WATCH_ROUTE,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
      const threadIds = yield* watch.list;
      return HttpServerResponse.jsonUnsafe({ threadIds });
    }),
  );

const setRoute = (watch: Watch["Service"]) =>
  HttpRouter.add(
    "POST",
    WATCH_ROUTE,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SetWatchedBody)),
        Effect.option,
      );
      if (body._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
      const watched = yield* watch.setWatched(
        ThreadId.make(body.value.threadId),
        body.value.watched,
      );
      return HttpServerResponse.jsonUnsafe({ watched });
    }),
  );

const layerService = Layer.effect(
  Watch,
  Effect.gen(function* () {
    const built = yield* make;
    yield* built.start;
    return built.service;
  }),
).pipe(Layer.provide(ProjectionStore.layer));

/** The watcher and its routes; mounted beside the server's other raw routes. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const watch = yield* Watch;
    return Layer.mergeAll(listRoute(watch), setRoute(watch));
  }),
).pipe(Layer.provide(layerService));

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { eventClearsWatch, makeWatchFile } from "./watch.ts";

const event = (type: OrchestrationV2DomainEvent["type"], threadId = "thread-a") => ({
  type,
  threadId: ThreadId.make(threadId),
});

const withFile = <A, E>(
  body: (
    filePath: string,
  ) => Effect.Effect<A, E, FileSystem.FileSystem | NodeServices.NodeServices>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-watch-" });
    return yield* body(`${root}/personal/watched-threads.json`);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("watch on the server", () => {
  it.effect("keeps watched threads across restarts in its own file", () =>
    withFile((filePath) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const first = yield* makeWatchFile(filePath);
        yield* first.set("thread-a", true);
        yield* first.set("thread-b", true);
        yield* first.set("thread-b", true);
        yield* first.set("thread-a", false);
        const reopened = yield* makeWatchFile(filePath);
        assert.deepStrictEqual(reopened.list(), ["thread-b"]);
        assert.isTrue(reopened.has("thread-b"));
        yield* fs.writeFileString(filePath, "not json");
        assert.deepStrictEqual((yield* makeWatchFile(filePath)).list(), []);
      }),
    ),
  );

  it.effect("clears a watch when its thread is settled, archived or deleted", () =>
    withFile((filePath) =>
      Effect.gen(function* () {
        const file = yield* makeWatchFile(filePath);
        for (const id of ["a", "b", "c", "d"]) yield* file.set(`thread-${id}`, true);
        yield* file.observe(event("thread.settled", "thread-a"));
        yield* file.observe(event("thread.archived", "thread-b"));
        yield* file.observe(event("thread.deleted", "thread-c"));
        assert.deepStrictEqual(file.list(), ["thread-d"]);
        // The cleared watch is gone after a restart too.
        assert.deepStrictEqual((yield* makeWatchFile(filePath)).list(), ["thread-d"]);
      }),
    ),
  );

  it.effect("keeps the watch through runs, visits and un-settles", () =>
    withFile((filePath) =>
      Effect.gen(function* () {
        const file = yield* makeWatchFile(filePath);
        yield* file.set("thread-a", true);
        for (const type of [
          "thread.visited",
          "thread.unsettled",
          "thread.marked-unread",
          "thread.pinned",
        ] as const) {
          yield* file.observe(event(type));
        }
        // Another thread settling leaves this one alone.
        yield* file.observe(event("thread.settled", "thread-z"));
        assert.deepStrictEqual(file.list(), ["thread-a"]);
        assert.isFalse(eventClearsWatch({ type: "thread.unsettled" }));
        assert.isTrue(eventClearsWatch({ type: "thread.settled" }));
      }),
    ),
  );
});

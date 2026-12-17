import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Command } from "effect/cli";

import { threadCommand, ThreadToolSessionConnector } from "../../cli/thread.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../../serverRuntimeState.ts";
import { sendInput, sendLabel } from "./cliFlags.ts";

it("--author names the CLI session; --delivery joins the send", () => {
  assert.deepStrictEqual(sendLabel({ author: Option.some("William"), delivery: Option.none() }), {
    clientLabel: "t3 thread cli · author:william",
  });
  assert.deepStrictEqual(sendLabel({ author: Option.none(), delivery: Option.none() }), {});
  assert.deepStrictEqual(sendInput({ author: Option.none(), delivery: Option.some("routine") }), {
    delivery: "routine",
  });
  assert.deepStrictEqual(sendInput({ author: Option.none(), delivery: Option.none() }), {});
});

it.effect(
  "t3 thread send --author sync-upstream --delivery fyi sends the delivery it was given",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-author-" });
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const sends: unknown[] = [];
      yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        "thread-1",
        "Upstream sync passed",
        "--author",
        "sync-upstream",
        "--delivery",
        "fyi",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.provideService(ThreadToolSessionConnector, () =>
          Effect.succeed({
            call: (tool: string, args: Record<string, unknown>) => {
              if (tool === "t3_pending_request") {
                return Effect.succeed({ structuredContent: { requestIds: [] } });
              }
              if (tool !== "t3_thread_send") return Effect.die(`unexpected ${tool} call`);
              sends.push(args);
              return Effect.succeed({
                structuredContent: {
                  threadId: "thread-1",
                  link: "t3-thread://thread-1",
                  messageId: "message-1",
                  delivery: "filed",
                },
              });
            },
          }),
        ),
      );
      assert.deepStrictEqual(sends, [
        {
          threadId: "thread-1",
          message: "Upstream sync passed",
          mode: "queue",
          delivery: "fyi",
        },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { SECRET_FILE_ENV, attachedDesktopBootstrapSecret } from "./attachedDesktop.ts";

// personal personalApp: the launchd server reads the desktop secret it shares with the signed app.
const withEnv = (env: Record<string, string>) =>
  attachedDesktopBootstrapSecret.pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

describe("attachedDesktopBootstrapSecret", () => {
  it.effect("is absent unless the server tool names a secret file", () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* withEnv({}));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads the trimmed secret, and treats a missing or empty file as absent", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-attached-desktop-" });
      yield* fileSystem.writeFileString(`${dir}/secret`, "abc123\n");
      yield* fileSystem.writeFileString(`${dir}/empty`, "\n");
      assert.strictEqual(yield* withEnv({ [SECRET_FILE_ENV]: `${dir}/secret` }), "abc123");
      assert.isUndefined(yield* withEnv({ [SECRET_FILE_ENV]: `${dir}/empty` }));
      assert.isUndefined(yield* withEnv({ [SECRET_FILE_ENV]: `${dir}/missing` }));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

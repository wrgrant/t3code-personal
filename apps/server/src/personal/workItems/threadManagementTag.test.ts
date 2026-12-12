import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { ThreadManagement } from "./threadManagementTag.ts";

it("shares upstream's ThreadManagementService key", () => {
  assert.strictEqual(ThreadManagement.key, ThreadManagementService.ThreadManagementService.key);
});

it.effect("resolves the service upstream's tag provides", () =>
  Effect.gen(function* () {
    const shape = {} as ThreadManagementService.ThreadManagementServiceShape;
    const resolved = yield* Effect.service(ThreadManagement).pipe(
      Effect.provideService(ThreadManagementService.ThreadManagementService, shape),
    );
    assert.strictEqual(resolved, shape);
  }),
);

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { makeAgentRolesFile } from "./agentRoles.ts";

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
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-roles-" });
    return yield* body(`${root}/personal/agent-roles.json`);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("agent roles on the server", () => {
  it.effect("keeps each thread's role across restarts in its own file", () =>
    withFile((filePath) =>
      Effect.gen(function* () {
        const first = yield* makeAgentRolesFile(filePath);
        yield* first.set("david", "inner");
        yield* first.set("studio", "inner");
        yield* first.set("studio", "area");
        yield* first.set("worker", "area");
        yield* first.set("worker", null);
        yield* first.set("never-an-agent", null);
        const reopened = yield* makeAgentRolesFile(filePath);
        assert.deepStrictEqual(reopened.roles(), { david: "inner", studio: "area" });
      }),
    ),
  );

  it.effect("moves an unreadable file aside instead of saving over it", () =>
    withFile((filePath) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = filePath.replace(/\/[^/]+$/, "");
        yield* fs.makeDirectory(dir, { recursive: true });
        // Valid JSON with an unknown role fails decoding just like "not json" does.
        const corrupt = JSON.stringify({ roles: { a: "boss" } });
        yield* fs.writeFileString(filePath, corrupt);
        const file = yield* makeAgentRolesFile(filePath);
        assert.deepStrictEqual(file.roles(), {});
        yield* file.set("david", "inner");
        const asides = (yield* fs.readDirectory(dir)).filter((name) =>
          name.startsWith("agent-roles.json.corrupt-"),
        );
        assert.strictEqual(asides.length, 1);
        assert.strictEqual(yield* fs.readFileString(`${dir}/${asides[0]}`), corrupt);
        assert.deepStrictEqual((yield* makeAgentRolesFile(filePath)).roles(), { david: "inner" });
      }),
    ),
  );

  it.effect("drops a role only when its thread is deleted", () =>
    withFile((filePath) =>
      Effect.gen(function* () {
        const file = yield* makeAgentRolesFile(filePath);
        yield* file.set("thread-a", "inner");
        yield* file.set("thread-b", "area");
        for (const type of ["thread.settled", "thread.archived", "thread.visited"] as const) {
          yield* file.observe(event(type));
        }
        assert.deepStrictEqual(file.roles(), { "thread-a": "inner", "thread-b": "area" });
        yield* file.observe(event("thread.deleted", "thread-b"));
        yield* file.observe(event("thread.deleted", "thread-z"));
        assert.deepStrictEqual((yield* makeAgentRolesFile(filePath)).roles(), {
          "thread-a": "inner",
        });
      }),
    ),
  );

  it.effect("keeps each agent's soul slug beside its role, and drops it with the role", () =>
    withFile((filePath) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* makeAgentRolesFile(filePath);
        yield* file.set("david", "inner");
        yield* file.set("studio", "area");
        assert.strictEqual(yield* file.setSoul("david", "david"), true);
        assert.strictEqual(yield* file.setSoul("studio", "t3-personal"), true);
        assert.strictEqual(yield* file.setSoul("worker", "worker"), false);
        const reopened = yield* makeAgentRolesFile(filePath);
        assert.deepStrictEqual(reopened.souls(), { david: "david", studio: "t3-personal" });
        assert.deepStrictEqual(reopened.roles(), { david: "inner", studio: "area" });
        yield* reopened.set("studio", null);
        yield* reopened.observe(event("thread.deleted", "david"));
        assert.deepStrictEqual((yield* makeAgentRolesFile(filePath)).souls(), {});
        // A file without souls, as older servers wrote it, still reads.
        yield* fs.writeFileString(filePath, JSON.stringify({ roles: { a: "inner" } }));
        assert.deepStrictEqual((yield* makeAgentRolesFile(filePath)).roles(), { a: "inner" });
        // A malformed slug is dropped on its own; the roles survive it.
        yield* fs.writeFileString(
          filePath,
          JSON.stringify({ roles: { a: "inner", b: "area" }, soul: { a: "../etc", b: "b" } }),
        );
        const mixed = yield* makeAgentRolesFile(filePath);
        assert.deepStrictEqual(mixed.roles(), { a: "inner", b: "area" });
        assert.deepStrictEqual(mixed.souls(), { b: "b" });
      }),
    ),
  );
});

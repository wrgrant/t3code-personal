import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as WorkItemsHandlers from "./handlers.ts";
import { WorkItemsToolkit } from "./tools.ts";
import * as WorkItems from "./WorkItems.ts";
import { WorkItemStore } from "./WorkItemStore.ts";

const threadId = ThreadId.make("thread:david");

it.effect("item_add, item_update and item_list act on the calling thread by default", () =>
  Effect.gen(function* () {
    WorkItems.setStoreForTests(new WorkItemStore(":memory:"));
    const woken: string[] = [];
    const dependencies = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment:items"),
        requestNamespace: "provider:items",
        thread: {
          threadId,
          providerSessionId: "provider:items",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.succeed(liveThreadShell(id, id === threadId ? {} : { activeRunId: null })),
        sendToThread: (input) =>
          Effect.sync(() => {
            woken.push(input.threadId);
            return {} as never;
          }),
      }),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* WorkItemsToolkit;
      const call = <Name extends keyof typeof toolkit.tools>(
        name: Name,
        params: Parameters<typeof toolkit.handle<Name>>[1],
      ) =>
        toolkit.handle(name, params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );

      expect(
        yield* call("item_add", {
          title: "Login PR",
          links: { prUrl: "https://github.com/o/r/pull/1" },
          wakeAt: "2030-01-01T00:00:00Z",
        }),
      ).toMatchObject({
        ref: "W1",
        ownerThreadId: threadId,
        requester: "william",
        status: "worker on it",
        links: { prUrl: "https://github.com/o/r/pull/1" },
        wakeAt: "2030-01-01T00:00:00.000Z",
      });
      expect(
        yield* call("item_add", { title: "Pricing", ownerThreadId: "thread:worker" }),
      ).toMatchObject({
        ref: "W1",
        ownerThreadId: "thread:worker",
        requester: threadId,
      });
      yield* WorkItems.runDueWakes;
      expect(woken).toEqual(["thread:worker"]);
      // Only a card sets waiting on William.
      expect(
        yield* call("item_update", { item: "W1", status: "waiting on William" }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("t3_request_decision"),
      });
      // Blocking says what it waits on (W40).
      expect(
        yield* call("item_update", { item: "W1", status: "blocked", wakeAt: "" }),
      ).toMatchObject({ code: "invalid_request", message: expect.stringContaining("blockedOn") });
      expect(
        yield* call("item_update", {
          item: "W1",
          status: "blocked",
          blockedOn: [{ kind: "date", ref: "2099-01-01T00:00:00Z" }],
        }),
      ).toMatchObject({ ref: "W1", status: "blocked", blockedOn: [{ kind: "date" }] });
      expect(yield* call("item_update", { item: "W1", wakeAt: "soon" })).toMatchObject({
        code: "invalid_request",
      });
      expect(yield* call("item_list", {})).toMatchObject({
        items: [{ ref: "W1", title: "Login PR", status: "blocked" }],
      });
      expect(yield* call("item_list", { threadId: "thread:worker" })).toMatchObject({
        items: [{ ref: "W1", title: "Pricing" }],
      });
      // A new deliverable closes with what it proved (W88).
      expect(yield* call("item_update", { item: "W1", status: "done" })).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("`proven`"),
      });
      yield* call("item_update", {
        item: "W1",
        status: "done",
        result: "Login PR merged",
        proven: "verified",
        evidence: "PR #1 merged; CI green",
      });
      expect(yield* call("item_list", {})).toEqual({ items: [] });
      expect(yield* call("item_list", { includeClosed: true })).toMatchObject({
        items: [{ ref: "W1", status: "done" }],
      });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(WorkItemsHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
      Effect.ensuring(Effect.sync(() => WorkItems.setStoreForTests(undefined))),
    );
  }),
);

it.effect("item_list with query searches every thread's open items and links each owner", () =>
  Effect.gen(function* () {
    WorkItems.setStoreForTests(new WorkItemStore(":memory:"));
    const dependencies = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment:items"),
        requestNamespace: "provider:items",
        thread: {
          threadId,
          providerSessionId: "provider:items",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.succeed({
            ...liveThreadShell(id, {}),
            title: id === "thread:personal" ? "T3 Personalization" : "Other",
          }),
      }),
    );
    yield* Effect.gen(function* () {
      yield* WorkItems.addItem("william", {
        title: "MCP servers",
        ownerThreadId: "thread:personal",
        note: "Which servers each provider loads",
      });
      yield* WorkItems.addItem("william", { title: "Gift budget", ownerThreadId: "thread:home" });
      const done = yield* WorkItems.addItem("william", {
        title: "Old MCP cleanup",
        ownerThreadId: "thread:personal",
      });
      yield* WorkItems.updateItem(undefined, done.id, { status: "done" });
      const toolkit = yield* WorkItemsToolkit;
      const list = (query: string) =>
        toolkit.handle("item_list", { query }).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      expect(yield* list("mcp servers")).toMatchObject({
        items: [
          {
            ref: "W1",
            title: "MCP servers",
            status: "worker on it",
            ownerThreadId: "thread:personal",
            ownerThreadLink:
              "[T3 Personalization](t3-thread://v2/environment:items/thread:personal)",
          },
        ],
      });
      expect(yield* list("calendar")).toEqual({ items: [] });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(WorkItemsHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
      Effect.ensuring(Effect.sync(() => WorkItems.setStoreForTests(undefined))),
    );
  }),
);

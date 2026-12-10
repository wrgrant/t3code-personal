import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { CODEX_DIRECT_ONLY_T3_TOOL_SET } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { advertisedJsonSchema } from "../../mcp/advertisedJsonSchema.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as McpToolExposure from "../../mcp/McpToolExposure.ts";
import { WorkItemsToolkit } from "../workItems/tools.ts";
import { fakeClient } from "./MemoryRecall.testkit.ts";
import * as MemoryRecall from "./MemoryRecall.ts";
import { RecallStore } from "./RecallStore.ts";
import { VaultSearchUnavailable } from "./vaultSearchClient.ts";
import * as VaultSearchTool from "./vaultSearchTool.ts";

const context = Layer.succeed(McpInvocationContext.McpInvocationContext, {
  environmentId: EnvironmentId.make("environment:vault"),
  requestNamespace: "provider:vault",
  thread: {
    threadId: ThreadId.make("thread:vault"),
    providerSessionId: "provider:vault",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
});

const call = (params: { query: string; mode?: "notes" | "threads"; path?: string; k?: number }) =>
  Effect.gen(function* () {
    const toolkit = yield* VaultSearchTool.VaultSearchToolkit;
    return yield* toolkit.handle("vault_search", params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(VaultSearchTool.handlers).pipe(Layer.provideMerge(context)),
    ),
  );

const withClient = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const store = new RecallStore(":memory:");
      const uninstall = MemoryRecall.install({
        store,
        client: {
          ...fakeClient,
          threads: () =>
            Effect.succeed([
              {
                thread_id: "compress",
                title: "Compress Screen Share Recording",
                cosine: 0.717,
                updated_at: "2026-12-05T07:37:45Z",
                t3_link: "t3-thread://v2/env/compress",
                snippet: "Wispr has the full call audio on disk",
              },
            ]),
        },
        isFirstUserMessage: () => Effect.succeed(false),
        itemsAbout: () => Effect.succeed([]),
      });
      return () => (uninstall(), store.close());
    }),
    () => effect,
    (release) => Effect.sync(release),
  );

describe("vault_search", () => {
  it.effect("returns ranked notes with their full path, title, snippet and score", () =>
    withClient(
      Effect.gen(function* () {
        const result = (yield* call({ query: "call audio" })) as {
          hits: ReadonlyArray<Record<string, unknown>>;
        };
        assert.deepStrictEqual(result.hits[0], {
          title: "Raw call audio lives in Wispr",
          path: "/vault/memory/meeting-notes-in-wispr-flow.md",
          snippet: "--- description: Raw call audio lives in Wispr --- upload.ogg has both sides",
          score: 0.73,
        });
      }),
    ),
  );

  it.effect("returns threads with their link and last update in threads mode", () =>
    withClient(
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* call({ query: "call audio", mode: "threads" }), {
          hits: [
            {
              title: "Compress Screen Share Recording",
              link: "t3-thread://v2/env/compress",
              updated: "2026-12-05T07:37:45Z",
              snippet: "Wispr has the full call audio on disk",
              score: 0.717,
            },
          ],
        });
      }),
    ),
  );

  it.effect("says so when the daemon is unreachable", () =>
    Effect.gen(function* () {
      const store = new RecallStore(":memory:");
      const uninstall = MemoryRecall.install({
        store,
        client: {
          ...fakeClient,
          notes: () => Effect.fail(new VaultSearchUnavailable({ message: "connection refused" })),
        },
        isFirstUserMessage: () => Effect.succeed(false),
        itemsAbout: () => Effect.succeed([]),
      });
      try {
        const result = (yield* call({ query: "x" })) as { code: string; message: string };
        assert.strictEqual(result.code, "orchestration_error");
        assert.include(result.message, "vault-search isn't answering");
      } finally {
        uninstall();
        store.close();
      }
    }),
  );

  it("keeps its definition under 1 KB", () => {
    const tool = VaultSearchTool.VaultSearchToolkit.tools.vault_search;
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        inputSchema: advertisedJsonSchema(tool),
      }),
    ).length;
    assert.isBelow(bytes, 1024);
  });
});

describe("every provider sees the tools", () => {
  it("lists vault_search up front for Codex and deferring ACP sessions", () => {
    const exposure = McpToolExposure.make(
      () => [],
      () => Effect.void,
    );
    assert.isTrue(exposure.isListed("session", "vault_search", "deferred-proxy"));
    assert.isTrue(exposure.isListed("session", "vault_search", "deferred"));
    assert.isTrue(CODEX_DIRECT_ONLY_T3_TOOL_SET.has("vault_search"));
  });

  it.effect("finds item_list's cross-thread search through an ACP session's tool search", () =>
    Effect.gen(function* () {
      const tools = Object.values(WorkItemsToolkit.tools).map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: {},
      }));
      const exposure = McpToolExposure.make(
        () => tools,
        () => Effect.void,
      );
      const found = yield* exposure.search("session", "search open work items every thread");
      assert.strictEqual(found[0]?.name, "item_list");
      assert.include(found[0]?.description ?? "", "`query` searches every thread's open items");
      // Codex lists item_list on T3's main registration, where its own tool search finds it.
      assert.isFalse(CODEX_DIRECT_ONLY_T3_TOOL_SET.has("item_list"));
    }),
  );
});

// oxlint-disable effecttsgo/node-builtin-import -- a fake vault-search daemon on a real socket.
import * as NodeHttp from "node:http";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient } from "effect/http";

import * as MemoryRecall from "./MemoryRecall.ts";
import { RecallStore } from "./RecallStore.ts";
import { makeVaultSearchClient, type VaultSearchClient } from "./vaultSearchClient.ts";

const background = (prefix: string) =>
  Array.from({ length: 12 }, (_, i) => ({ path: `${prefix}-${i}.md`, cosine: 0.6, text: "x" }));

/** Answers like the real daemon: the Wispr note and one thread stand out for call-audio messages. */
const answer = (url: URL): unknown => {
  const q = url.searchParams.get("q") ?? "";
  const about = /call audio|screen recording/i.test(q);
  if (url.pathname === "/status") return { vault: "/vault" };
  if (url.pathname === "/threads") {
    return {
      results: [
        ...(about
          ? [
              {
                thread_id: "compress",
                title: "Compress Screen Share Recording",
                cosine: 0.75,
                updated_at: "2026-12-05T07:37:45Z",
                t3_link: "t3-thread://v2/env/compress",
              },
            ]
          : []),
        { thread_id: "self", title: "This thread", cosine: 0.95 },
        ...Array.from({ length: 12 }, (_, i) => ({
          thread_id: `t${i}`,
          title: `T${i}`,
          cosine: 0.6,
        })),
      ],
    };
  }
  const memoryOnly = url.searchParams.get("path") === "memory/";
  return {
    results: [
      { path: "memory/MEMORY.md", cosine: 0.99, text: "index" },
      ...(about && memoryOnly
        ? [
            {
              path: "memory/meeting-notes-in-wispr-flow.md",
              cosine: 0.73,
              text: "---\ndescription: Raw call audio lives in Wispr\n---\nupload.ogg",
            },
          ]
        : []),
      ...background(memoryOnly ? "memory/other" : "notes/other"),
    ],
  };
};

const withDaemon = <A, E, R>(
  use: (baseUrl: string) => Effect.Effect<A, E, R>,
  options: { readonly status?: number } = {},
) =>
  Effect.acquireUseRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const server = NodeHttp.createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://daemon");
        response.writeHead(options.status ?? 200, { "content-type": "application/json" });
        response.end(JSON.stringify(answer(url)));
      });
      server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
    (server) => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      return use(`http://127.0.0.1:${port}`);
    },
    (server) => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void))),
  );

const install = (client: VaultSearchClient, options: { enabled?: boolean } = {}) => {
  const store = new RecallStore(":memory:");
  store.setSettings({ enabled: options.enabled ?? true });
  const firstMessages = new Set(["m1"]);
  const uninstall = MemoryRecall.install({
    store,
    client,
    isFirstUserMessage: (_threadId, messageId) => Effect.succeed(firstMessages.has(messageId)),
    itemsAbout: () => Effect.succeed([]),
  });
  return { store, release: () => (uninstall(), store.close()) };
};

const recall = (messageId: string, text: string, skip = false) =>
  MemoryRecall.withRecall("self", skip, { id: messageId, text }, text);

const realClient = (baseUrl: string) =>
  Effect.map(HttpClient.HttpClient, (http) => makeVaultSearchClient(http, baseUrl));

describe("first-message recall", () => {
  it.effect("adds the notes and threads a first message is about, and nothing on later turns", () =>
    withDaemon((baseUrl) =>
      Effect.gen(function* () {
        const { store, release } = install(yield* realClient(baseUrl));
        try {
          const ask = "Combine the call audio with my screen recording";
          const text = yield* recall("m1", ask);
          assert.include(text, `${ask}\n\n<recalled_context>`);
          assert.include(text, '<note path="/vault/memory/meeting-notes-in-wispr-flow.md"');
          assert.include(text, 'title="Raw call audio lives in Wispr"');
          assert.include(text, '<thread title="Compress Screen Share Recording"');
          assert.notInclude(text, "MEMORY.md");
          assert.notInclude(text, "This thread");
          // A retried start of the same turn gets the same block.
          assert.strictEqual(yield* recall("m1", ask), text);
          // The thread's later messages add nothing, even on the same topic.
          assert.strictEqual(yield* recall("m2", ask), ask);
          assert.deepStrictEqual(Object.keys(store.forThread("self")), ["m1"]);
        } finally {
          release();
        }
      }),
    ).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it.effect("adds nothing when nothing stands out, recall is off, or the turn is skipped", () =>
    withDaemon((baseUrl) =>
      Effect.gen(function* () {
        const client = yield* realClient(baseUrl);
        let installed = install(client);
        try {
          assert.strictEqual(yield* recall("m1", "gift ideas"), "gift ideas");
          assert.strictEqual(
            yield* recall("m1", "/compact call audio", true),
            "/compact call audio",
          );
        } finally {
          installed.release();
        }
        installed = install(client, { enabled: false });
        try {
          assert.strictEqual(yield* recall("m1", "the call audio"), "the call audio");
        } finally {
          installed.release();
        }
      }),
    ).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it.effect("adds nothing when the daemon is down", () =>
    withDaemon(
      (baseUrl) =>
        Effect.gen(function* () {
          const { release } = install(yield* realClient(baseUrl));
          try {
            assert.strictEqual(yield* recall("m1", "the call audio"), "the call audio");
          } finally {
            release();
          }
        }),
      { status: 502 },
    ).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it.effect("gives up after half a second rather than hold the turn", () =>
    Effect.gen(function* () {
      const { release } = install({
        vaultRoot: Effect.never,
        notes: () => Effect.never,
        threads: () => Effect.never,
      });
      try {
        const fiber = yield* Effect.forkChild(recall("m1", "the call audio"));
        yield* TestClock.adjust("500 millis");
        assert.strictEqual(yield* Fiber.join(fiber), "the call audio");
      } finally {
        release();
      }
    }),
  );

  it.effect("leaves the text alone when the server has no recall installed", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* recall("m1", "the call audio"), "the call audio");
    }),
  );
});

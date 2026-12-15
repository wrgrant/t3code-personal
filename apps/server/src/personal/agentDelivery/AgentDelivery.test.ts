import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestratorMcpThreadSendInput,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";

import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";
import { setSoulsForTests } from "../agentRoles.ts";
import * as WorkItems from "../workItems/WorkItems.ts";
import { WorkItemStore } from "../workItems/WorkItemStore.ts";
import { NOTE_DIGEST_SHOWN } from "../workItems/format.ts";
import { holdSend } from "./AgentDelivery.ts";
import { ROUTINE_WINDOW_MS } from "../workItems/WorkItems.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Layer from "effect/Layer";

const DAVID = "thread:david";
const WORKER = "thread:worker";

interface Sent {
  readonly threadId: string;
  readonly text: string;
  readonly messageId: string;
  readonly summary: string | undefined;
}

/**
 * A fake T3 with David's thread and a worker thread. `turnStarts` counts every message that would
 * start a provider turn on David's thread: upstream sends (a real request) and wake digests.
 */
const harness = <A, E>(
  body: (t: {
    readonly store: WorkItemStore;
    readonly sent: Sent[];
    readonly busy: Set<string>;
    readonly upstreamSends: string[];
    readonly send: (
      input: Partial<OrchestratorMcpThreadSendInput> & { readonly message: string },
      options?: { readonly initiator?: "user" | "agent"; readonly clientRequestId?: string },
    ) => Effect.Effect<string>;
  }) => Effect.Effect<A, E, ThreadManagement.ThreadManagementService>,
) =>
  Effect.gen(function* () {
    const store = new WorkItemStore(":memory:");
    const sent: Sent[] = [];
    const busy = new Set<string>();
    const upstreamSends: string[] = [];
    let messages = 0;
    WorkItems.setStoreForTests(store);
    setSoulsForTests({ [DAVID]: "david" });
    const shell = (threadId: string) => ({
      ...liveThreadShell(ThreadId.make(threadId), {
        activeRunId: busy.has(threadId) ? RunId.make("run:busy") : null,
      }),
      latestRunId: RunId.make(`run:${threadId}:latest`),
    });
    let initiator: "user" | "agent" = "agent";
    const threadManagement = {
      getThreadShell: (threadId: string) => Effect.succeed(shell(threadId)),
      getThreadRecords: (threadId: string, fields: ReadonlyArray<string>) =>
        Effect.succeed(
          fields.includes("messages")
            ? {
                messages: [
                  { createdBy: initiator, creationSource: initiator === "user" ? "web" : "mcp" },
                ],
              }
            : { runs: [{ id: RunId.make(`run:${threadId}:latest`), status: "completed" }] },
        ),
      sendToThread: (input: { threadId: string; text: string; messageId: string }) =>
        Effect.sync(() => {
          sent.push({
            threadId: input.threadId,
            text: input.text,
            messageId: input.messageId,
            summary: (input as { notification?: { summary?: string } }).notification?.summary,
          });
          return {} as never;
        }),
    } as unknown as ThreadManagementServiceShape;
    const projection = (id: string) => ({
      thread: { id, title: id, lineage: { rootThreadId: id, parentThreadId: null } },
      runs: [{ id: RunId.make(`run:${id}`), ordinal: 1, status: "running", userMessageId: "m" }],
    });
    const send = (
      input: Partial<OrchestratorMcpThreadSendInput> & { readonly message: string },
      options: { readonly initiator?: "user" | "agent"; readonly clientRequestId?: string } = {},
    ) =>
      Effect.gen(function* () {
        initiator = options.initiator ?? "agent";
        messages += 1;
        // Upstream derives this from clientRequestId; a retry that reuses it gets the same id.
        const messageId = MessageId.make(
          `message:${options.clientRequestId ?? `call-${messages}`}`,
        );
        const held = yield* holdSend({
          threadManagement,
          scope: { environmentId: "environment:test", client: undefined } as never,
          parent: projection(WORKER) as never,
          target: projection(DAVID) as never,
          input: { threadId: ThreadId.make(DAVID), ...input } as OrchestratorMcpThreadSendInput,
          messageId,
        });
        if (held === undefined) {
          // Upstream's path: a real send starts or queues a turn on David's thread.
          upstreamSends.push(messageId);
          return "upstream";
        }
        return held.delivery;
      });
    const layer = Layer.succeed(ThreadManagement.ThreadManagementService, threadManagement);
    return yield* body({ store, sent, busy, upstreamSends, send }).pipe(
      Effect.provide(layer),
      Effect.ensuring(
        Effect.sync(() => {
          WorkItems.setStoreForTests(undefined);
          setSoulsForTests(undefined);
        }),
      ),
    );
  });

const tick = (ms: number) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(ms);
    yield* WorkItems.runDueWakes;
  });

describe("agent delivery", () => {
  it.effect("50 routine notes in 30 minutes, with retries, start one turn with one digest", () =>
    harness(({ sent, send, store }) =>
      Effect.gen(function* () {
        // 50 distinct notes, one every 35 s, and a retry of every fifth (same clientRequestId).
        for (let n = 0; n < 50; n++) {
          assert.strictEqual(
            yield* send({ message: `progress ${n}` }, { clientRequestId: `note-${n}` }),
            "batched",
          );
          if (n % 5 === 0)
            yield* send({ message: `progress ${n}` }, { clientRequestId: `note-${n}` });
          yield* tick(35_000);
        }
        // 30 minutes after the first note: nothing has gone out before the window closes.
        assert.strictEqual(sent.length, 0);
        yield* tick(ROUTINE_WINDOW_MS - 50 * 35_000);
        assert.strictEqual(sent.length, 1, "one digest when the window closes");
        const digest = sent[0]!;
        assert.strictEqual(digest.threadId, DAVID);
        assert.strictEqual(digest.summary, "50 agent notes");
        assert.include(digest.text, "Agent notes, batched (50)");
        assert.include(digest.text, `+${50 - NOTE_DIGEST_SHOWN} more`);
        // The digest holds every distinct event id exactly once, retries included.
        const rendered = WorkItems.renderWakeMessage(DAVID, digest.messageId);
        assert.ok(rendered !== undefined && rendered !== "stale");
        const ids = rendered.items.map((ref) =>
          ref.reason.kind === "note" ? ref.reason.eventId : "",
        );
        assert.strictEqual(ids.length, 50);
        assert.strictEqual(new Set(ids).size, 50);
        // Every note stays searchable in full, including the ones past the first N lines.
        assert.strictEqual(store.searchNotes("progress 49", 50).length, 1);
        // No other turn starts at all.
        yield* tick(3 * ROUTINE_WINDOW_MS);
        assert.strictEqual(sent.length, 1);
      }),
    ),
  );

  it.effect("a busy recipient gets the digest once after its turn, not once per note", () =>
    harness(({ sent, send, busy }) =>
      Effect.gen(function* () {
        busy.add(DAVID);
        for (let n = 0; n < 50; n++) {
          yield* send({ message: `busy note ${n}` });
          yield* tick(60_000);
        }
        assert.strictEqual(sent.length, 0, "nothing while the turn runs, past the window too");
        busy.delete(DAVID);
        yield* tick(1_000);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0]!.summary, "50 agent notes");
        yield* tick(ROUTINE_WINDOW_MS * 2);
        assert.strictEqual(sent.length, 1);
      }),
    ),
  );

  it.effect("a real request still wakes David at once, and an item wake takes notes along", () =>
    harness(({ sent, send, upstreamSends }) =>
      Effect.gen(function* () {
        yield* send({ message: "note one" });
        yield* send({ message: "note two" });
        assert.strictEqual(yield* send({ message: "Please decide", delivery: "now" }), "upstream");
        assert.strictEqual(yield* send({ message: "Queue this", mode: "queue" }), "upstream");
        assert.strictEqual(
          yield* send({ message: "From William" }, { initiator: "user" }),
          "upstream",
        );
        assert.strictEqual(upstreamSends.length, 3);
        yield* tick(1_000);
        assert.strictEqual(sent.length, 0);
        // A work-item assignment is a real request: it wakes now and carries the notes with it.
        yield* WorkItems.addItem(WORKER, { title: "Check the export", ownerThreadId: DAVID });
        yield* tick(1_000);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0]!.summary, "Assigned W1 Check the export · 2 agent notes");
        assert.include(sent[0]!.text, "note one");
        yield* tick(ROUTINE_WINDOW_MS * 2);
        assert.strictEqual(sent.length, 1, "the notes went out once");
      }),
    ),
  );

  it.effect("an FYI note never reaches the thread, so no resume or replay reads it", () =>
    harness(({ sent, send, store, upstreamSends }) =>
      Effect.gen(function* () {
        assert.strictEqual(
          yield* send({ message: "fyi: nightly sync green", delivery: "fyi" }),
          "filed",
        );
        yield* tick(ROUTINE_WINDOW_MS * 4);
        assert.strictEqual(sent.length, 0);
        assert.strictEqual(upstreamSends.length, 0);
        assert.strictEqual(store.queuedWakes().length, 0);
        const found = store.searchNotes("nightly sync", 10);
        assert.strictEqual(found.length, 1);
        assert.strictEqual(found[0]!.class, "fyi");
        assert.strictEqual(found[0]!.senderThreadId, WORKER);
      }),
    ),
  );

  it.effect("the same event id is one entry; two facts with the same words are both kept", () =>
    harness(({ sent, send, store }) =>
      Effect.gen(function* () {
        yield* send({ message: "W12 merged" }, { clientRequestId: "w12-merged" });
        yield* send({ message: "W12 merged" }, { clientRequestId: "w12-merged" });
        yield* send({ message: "W12 merged" }, { clientRequestId: "w12-merged-again" });
        assert.strictEqual(store.queuedWakes().length, 2);
        assert.strictEqual(store.searchNotes("W12 merged", 10).length, 2);
        yield* tick(ROUTINE_WINDOW_MS);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0]!.summary, "2 agent notes");
        // Delivery is idempotent too: the digest's message id is stable for its frozen batch.
        assert.match(sent[0]!.messageId, /^personal-work-item-batch-message:/u);
      }),
    ),
  );

  it.effect("outside David's thread, an agent note is delivered as before", () =>
    harness(({ send }) =>
      Effect.gen(function* () {
        setSoulsForTests({});
        assert.strictEqual(yield* send({ message: "hello" }), "upstream");
      }),
    ),
  );
});

import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestratorMcpThreadSendInput,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";
import { setSoulsForTests } from "../agentRoles.ts";
import { NOTE_DIGEST_SHOWN } from "../workItems/format.ts";
import { WAKE_MESSAGE_PREFIX } from "../workItems/schemas.ts";
import * as WorkItems from "../workItems/WorkItems.ts";
import { WorkItemStore } from "../workItems/WorkItemStore.ts";
import { requeueIfNeverRan } from "../workItems/events.ts";
import { holdSend } from "./AgentDelivery.ts";
import { cliAuthorLabel } from "./cliAuthor.ts";

const DAVID = "thread:david";
const WORKER = "thread:worker";
const HOUR = 60 * 60 * 1000;

interface Sent {
  readonly threadId: string;
  readonly text: string;
  readonly messageId: string;
  readonly summary: string | undefined;
}

interface FakeMessage {
  readonly id: string;
  readonly createdBy: "user" | "agent" | "system";
  readonly creationSource: string;
  readonly senderThreadId?: string;
}

interface SendOptions {
  readonly clientRequestId?: string;
  /** The user messages of the sender's active run; the first started it. */
  readonly runMessages?: ReadonlyArray<FakeMessage>;
  /** The first message of the sender's thread (its first run). */
  readonly firstMessage?: FakeMessage;
  readonly outside?: boolean;
  /** Sent by `t3 thread send --author <name>`: a CLI session outside every thread. */
  readonly cliAuthor?: string;
}

const agentMessage = (id: string): FakeMessage => ({
  id,
  createdBy: "agent",
  creationSource: "mcp",
});

/**
 * A fake T3 with David's thread and a worker thread. `sent` holds every message the wake queue
 * sends; `upstreamSends` every send the hook let through to upstream's path.
 */
const harness = <A, E>(
  body: (t: {
    readonly store: WorkItemStore;
    readonly sent: Sent[];
    readonly busy: Set<string>;
    readonly upstreamSends: string[];
    /** Runs once while the wake sweep reads David's shell, as a turn starting at that moment. */
    readonly duringShellRead: { effect: Effect.Effect<unknown> | undefined };
    readonly send: (
      input: Partial<OrchestratorMcpThreadSendInput> & { readonly message: string },
      options?: SendOptions,
    ) => Effect.Effect<{ readonly delivery: string; readonly runId?: string | undefined }>;
  }) => Effect.Effect<A, E, ThreadManagement.ThreadManagementService>,
) =>
  Effect.gen(function* () {
    const store = new WorkItemStore(":memory:");
    const sent: Sent[] = [];
    const busy = new Set<string>();
    const upstreamSends: string[] = [];
    const duringShellRead: { effect: Effect.Effect<unknown> | undefined } = { effect: undefined };
    let calls = 0;
    let options: SendOptions = {};
    WorkItems.setStoreForTests(store);
    setSoulsForTests({ [DAVID]: "david" });
    const runMessages = () => options.runMessages ?? [agentMessage("m:run")];
    const firstMessage = () => options.firstMessage ?? agentMessage("m:first");
    const threadManagement = {
      getThreadShell: (threadId: string) =>
        Effect.suspend(() => {
          const during = duringShellRead.effect ?? Effect.void;
          duringShellRead.effect = undefined;
          return during;
        }).pipe(
          Effect.as({
            ...liveThreadShell(ThreadId.make(threadId), {
              activeRunId: busy.has(threadId) ? RunId.make("run:busy") : null,
            }),
            latestRunId: RunId.make(`run:${threadId}:latest`),
          }),
        ),
      getThreadRecords: (
        _threadId: string,
        fields: ReadonlyArray<string>,
        filter?: { readonly messageIds?: ReadonlyArray<string>; readonly messageRunIds?: unknown },
      ) =>
        Effect.succeed(
          fields.includes("runs")
            ? {
                runs: [
                  { id: RunId.make("run:first"), ordinal: 1, userMessageId: firstMessage().id },
                  { id: RunId.make("run:active"), ordinal: 2, userMessageId: runMessages()[0]!.id },
                ],
              }
            : filter?.messageRunIds !== undefined
              ? { messages: runMessages().map((message) => ({ ...message, role: "user" })) }
              : {
                  messages: [...runMessages(), firstMessage()]
                    .filter((message) => filter?.messageIds?.includes(message.id) ?? false)
                    .slice(0, 1),
                },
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
      runs: [
        {
          id: RunId.make("run:active"),
          ordinal: 2,
          status: "running",
          userMessageId: (options.runMessages ?? [agentMessage("m:run")])[0]!.id,
        },
      ],
    });
    const send = (
      input: Partial<OrchestratorMcpThreadSendInput> & { readonly message: string },
      sendOptions: SendOptions = {},
    ) =>
      Effect.gen(function* () {
        options = sendOptions;
        calls += 1;
        // Upstream derives this from clientRequestId; a retry that reuses it gets the same id.
        const messageId = MessageId.make(
          `message:${sendOptions.clientRequestId ?? `call-${calls}`}`,
        );
        const held = yield* holdSend({
          threadManagement,
          scope: {
            environmentId: "environment:test",
            thread: undefined,
            client:
              sendOptions.cliAuthor === undefined
                ? undefined
                : {
                    sessionId: "cli",
                    label: cliAuthorLabel(sendOptions.cliAuthor),
                    access: "full-access",
                  },
          } as never,
          parent:
            sendOptions.outside === true || sendOptions.cliAuthor !== undefined
              ? undefined
              : (projection(WORKER) as never),
          target: projection(DAVID) as never,
          input: { threadId: ThreadId.make(DAVID), ...input } as OrchestratorMcpThreadSendInput,
          messageId,
        });
        if (held === undefined) {
          // Upstream's path: a real send starts or queues a turn on David's thread.
          upstreamSends.push(messageId);
          return { delivery: "upstream" };
        }
        return { delivery: held.delivery, runId: (held as { readonly runId?: string }).runId };
      });
    const layer = Layer.succeed(ThreadManagement.ThreadManagementService, threadManagement);
    return yield* body({ store, sent, busy, upstreamSends, duringShellRead, send }).pipe(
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

/** The text David's next turn starts with, after the fork's turn context. */
const nextTurn = (text: string) => WorkItems.withTurnContext(DAVID, false, text);

describe("agent delivery", () => {
  it.effect("M3: 50 routine notes never start an idle turn; they ride David's next turn", () =>
    harness(({ sent, send, store }) =>
      Effect.gen(function* () {
        // 50 distinct notes, one every 35 s, and a retry of every fifth (same clientRequestId).
        for (let n = 0; n < 50; n++) {
          const result = yield* send(
            { message: `progress ${n}` },
            { clientRequestId: `note-${n}` },
          );
          assert.strictEqual(result.delivery, "batched");
          if (n % 5 === 0) {
            yield* send({ message: `progress ${n}` }, { clientRequestId: `note-${n}` });
          }
          yield* tick(35_000);
        }
        // Hours pass with David idle: no turn starts for the notes alone.
        yield* tick(6 * HOUR);
        assert.strictEqual(sent.length, 0, "no wake for notes alone");
        // His next turn (a heartbeat, William, a decision window) carries one digest.
        const turn = yield* nextTurn("Heartbeat");
        assert.include(turn, "Agent notes, batched (50)");
        assert.include(turn, `+${50 - NOTE_DIGEST_SHOWN} more`);
        // M2: every note id is listed, the overflow ones included, each once.
        const ids = Array.from({ length: 50 }, (_, n) => `message:note-${n}`);
        for (const id of ids) assert.strictEqual(turn.split(`[${id} from`).length - 1, 1, id);
        // Every note stays searchable in full, and listable by thread.
        assert.strictEqual(store.searchNotes("progress 49", 50).length, 1);
        const listed = yield* WorkItems.listNotes(DAVID);
        assert.strictEqual(listed.length, 50);
        // The digest went once: the turn after carries no notes.
        assert.notInclude(yield* nextTurn("Heartbeat"), "Agent notes");
        assert.strictEqual(sent.length, 0);
      }),
    ),
  );

  it.effect("M3: a busy recipient gets the digest with its next turn, once", () =>
    harness(({ sent, send, busy }) =>
      Effect.gen(function* () {
        busy.add(DAVID);
        for (let n = 0; n < 10; n++) {
          yield* send({ message: `busy note ${n}` });
          yield* tick(60_000);
        }
        busy.delete(DAVID);
        yield* tick(2 * HOUR);
        assert.strictEqual(sent.length, 0);
        assert.include(yield* nextTurn("William: morning"), "Agent notes, batched (10)");
        assert.notInclude(yield* nextTurn("William: thanks"), "Agent notes");
      }),
    ),
  );

  it.effect("a real request still wakes David at once, and an item wake takes notes along", () =>
    harness(({ sent, send, upstreamSends }) =>
      Effect.gen(function* () {
        yield* send({ message: "note one" });
        yield* send({ message: "note two" });
        assert.strictEqual(
          (yield* send({ message: "Please decide", delivery: "now" })).delivery,
          "upstream",
        );
        assert.strictEqual(
          (yield* send({ message: "Queue this", mode: "queue" })).delivery,
          "upstream",
        );
        assert.strictEqual(upstreamSends.length, 2);
        yield* tick(1_000);
        assert.strictEqual(sent.length, 0);
        // A work-item assignment is a real request: it wakes now and carries the notes with it.
        yield* WorkItems.addItem(WORKER, { title: "Check the export", ownerThreadId: DAVID });
        yield* tick(1_000);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0]!.summary, "Assigned W1 Check the export · 2 agent notes");
        assert.include(sent[0]!.text, "note one");
        assert.notInclude(yield* nextTurn("Heartbeat"), "Agent notes", "the notes went out once");
      }),
    ),
  );

  it.effect("H1: a run William spoke into relays to David now", () =>
    harness(({ send }) =>
      Effect.gen(function* () {
        const result = yield* send(
          { message: "Tell David to move my 2pm" },
          {
            runMessages: [
              { id: `${WAKE_MESSAGE_PREFIX}b1`, createdBy: "agent", creationSource: "server" },
              { id: "m:steer", createdBy: "user", creationSource: "mobile" },
            ],
          },
        );
        assert.strictEqual(result.delivery, "upstream");
      }),
    ),
  );

  it.effect("H2: a run a restart notice resumed relays to David now", () =>
    harness(({ send }) =>
      Effect.gen(function* () {
        const result = yield* send(
          { message: "Done with William's ask" },
          {
            runMessages: [
              { id: "personal-restart-notice:r1", createdBy: "agent", creationSource: "server" },
            ],
          },
        );
        assert.strictEqual(result.delivery, "upstream");
      }),
    ),
  );

  it.effect("H2: a run started by a wake carrying William's card answer relays now", () =>
    harness(({ send, store }) =>
      Effect.gen(function* () {
        const item = yield* WorkItems.addItem(WORKER, { title: "Book it", ownerThreadId: DAVID });
        store.update(item.id, { status: "done", answer: { text: "Yes, book it", at: 1 } }, 1);
        const wakeId = `${WAKE_MESSAGE_PREFIX}answered`;
        store.putWakeMessage(
          wakeId,
          JSON.stringify([{ itemId: item.id, reason: { kind: "done", ownerThreadId: DAVID } }]),
          1,
          0,
        );
        const answered = yield* send(
          { message: "William approved, please book" },
          { runMessages: [{ id: wakeId, createdBy: "agent", creationSource: "server" }] },
        );
        assert.strictEqual(answered.delivery, "upstream");
        // A plain wake with no answer is server work, so its notes are routine.
        const plainId = `${WAKE_MESSAGE_PREFIX}plain`;
        store.putWakeMessage(
          plainId,
          JSON.stringify([{ itemId: item.id, reason: { kind: "assigned", from: WORKER } }]),
          1,
          0,
        );
        const plain = yield* send(
          { message: "progress" },
          { runMessages: [{ id: plainId, createdBy: "agent", creationSource: "server" }] },
        );
        assert.strictEqual(plain.delivery, "batched");
      }),
    ),
  );

  it.effect("H3: a thread David launched reports to him now", () =>
    harness(({ send }) =>
      Effect.gen(function* () {
        const launched = yield* send(
          { message: "Blocked: need the API key" },
          {
            firstMessage: {
              id: "m:launch",
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: DAVID,
            },
          },
        );
        assert.strictEqual(launched.delivery, "upstream");
        const asked = yield* send(
          { message: "Here is the result" },
          {
            runMessages: [
              { id: "m:ask", createdBy: "agent", creationSource: "mcp", senderThreadId: DAVID },
            ],
          },
        );
        assert.strictEqual(asked.delivery, "upstream");
      }),
    ),
  );

  it.effect("M1: a held send names no run of David's", () =>
    harness(({ send }) =>
      Effect.gen(function* () {
        assert.strictEqual((yield* send({ message: "note" })).runId, undefined);
        assert.strictEqual((yield* send({ message: "fyi", delivery: "fyi" })).runId, undefined);
      }),
    ),
  );

  it.effect("L2: a retry that would classify differently returns the held result", () =>
    harness(({ send, upstreamSends }) =>
      Effect.gen(function* () {
        yield* send({ message: "W9 green" }, { clientRequestId: "w9" });
        const retry = yield* send(
          { message: "W9 green", delivery: "now" },
          { clientRequestId: "w9" },
        );
        assert.strictEqual(retry.delivery, "batched");
        assert.strictEqual(upstreamSends.length, 0);
      }),
    ),
  );

  it.effect("L3: an outside client's explicit fyi is filed", () =>
    harness(({ send, upstreamSends }) =>
      Effect.gen(function* () {
        const result = yield* send({ message: "nightly ok", delivery: "fyi" }, { outside: true });
        assert.strictEqual(result.delivery, "filed");
        assert.strictEqual(upstreamSends.length, 0);
      }),
    ),
  );

  it.effect("N1: a stale item wake does not send the notes on its own", () =>
    harness(({ sent, send, store }) =>
      Effect.gen(function* () {
        yield* send({ message: "note before" });
        const item = yield* WorkItems.addItem(WORKER, { title: "Gone soon", ownerThreadId: DAVID });
        // The item closes before the wake goes out, so the wake is stale.
        store.update(item.id, { status: "dropped" }, 1);
        yield* tick(1_000);
        assert.strictEqual(sent.length, 0);
        assert.include(yield* nextTurn("Heartbeat"), "note before");
      }),
    ),
  );

  it.effect("an FYI note never reaches the thread, so no resume or replay reads it", () =>
    harness(({ sent, send, store, upstreamSends }) =>
      Effect.gen(function* () {
        assert.strictEqual(
          (yield* send({ message: "fyi: nightly sync green", delivery: "fyi" })).delivery,
          "filed",
        );
        yield* tick(4 * HOUR);
        assert.strictEqual(sent.length, 0);
        assert.strictEqual(upstreamSends.length, 0);
        assert.strictEqual(store.queuedWakes().length, 0);
        assert.notInclude(yield* nextTurn("Heartbeat"), "nightly sync");
        const found = store.searchNotes("nightly sync", 10);
        assert.strictEqual(found.length, 1);
        assert.strictEqual(found[0]!.class, "fyi");
        assert.strictEqual(found[0]!.senderThreadId, WORKER);
        assert.strictEqual((yield* WorkItems.listNotes(DAVID))[0]!.class, "fyi");
      }),
    ),
  );

  it.effect("the same event id is one entry; two facts with the same words are both kept", () =>
    harness(({ send, store }) =>
      Effect.gen(function* () {
        yield* send({ message: "W12 merged" }, { clientRequestId: "w12-merged" });
        yield* send({ message: "W12 merged" }, { clientRequestId: "w12-merged" });
        yield* send({ message: "W12 merged" }, { clientRequestId: "w12-merged-again" });
        assert.strictEqual(store.queuedWakes().length, 2);
        assert.strictEqual(store.searchNotes("W12 merged", 10).length, 2);
        assert.include(yield* nextTurn("Heartbeat"), "Agent notes, batched (2)");
      }),
    ),
  );

  it.effect("N3: old delivered notes are pruned, pending ones kept", () =>
    harness(({ send, store }) =>
      Effect.gen(function* () {
        yield* send({ message: "old delivered" });
        yield* nextTurn("Heartbeat");
        yield* send({ message: "old pending" });
        yield* TestClock.adjust(100 * 24 * HOUR);
        yield* send({ message: "new" });
        assert.strictEqual(store.searchNotes("old delivered", 10).length, 0);
        assert.strictEqual(store.searchNotes("old pending", 10).length, 1);
      }),
    ),
  );

  it.effect("slice 2: the thread can show which notes rode which turn, with their senders", () =>
    harness(({ send, sent }) =>
      Effect.gen(function* () {
        WorkItems.setTitleFinderForTests((ids) =>
          Effect.succeed(
            new Map(ids.map((id) => [id, { title: `Title of ${id}`, archived: false }])),
          ),
        );
        yield* send({ message: "first routine" }, { clientRequestId: "r1" });
        yield* send({ message: "second routine" }, { clientRequestId: "r2" });
        yield* send({ message: "filed only", delivery: "fyi" }, { clientRequestId: "f1" });
        const before = (yield* WorkItems.presentThreadNotes(DAVID)).notes;
        assert.deepStrictEqual(
          before.map((note) => note.deliveredMessageId),
          [null, null, null],
          "nothing has ridden a turn yet",
        );
        yield* WorkItems.withTurnContext(DAVID, false, "William: morning", "message:william-1");
        const after = (yield* WorkItems.presentThreadNotes(DAVID)).notes;
        const byId = new Map(after.map((note) => [note.eventId, note]));
        assert.strictEqual(byId.get("message:r1")!.deliveredMessageId, "message:william-1");
        assert.strictEqual(byId.get("message:r2")!.deliveredMessageId, "message:william-1");
        assert.strictEqual(byId.get("message:f1")!.deliveredMessageId, null, "FYI never rides");
        assert.strictEqual(byId.get("message:f1")!.class, "fyi");
        assert.strictEqual(byId.get("message:r1")!.senderTitle, `Title of ${WORKER}`);
        assert.strictEqual(byId.get("message:r1")!.text, "first routine");
        // A later turn takes nothing and leaves the record where it was.
        yield* WorkItems.withTurnContext(DAVID, false, "William: thanks", "message:william-2");
        assert.strictEqual(
          (yield* WorkItems.presentThreadNotes(DAVID)).notes.filter(
            (note) => note.deliveredMessageId === "message:william-2",
          ).length,
          0,
        );
        // Notes that go along with an item wake are recorded under the wake message.
        yield* send({ message: "third routine" }, { clientRequestId: "r3" });
        yield* WorkItems.addItem(WORKER, { title: "Check the export", ownerThreadId: DAVID });
        yield* tick(1_000);
        assert.strictEqual(sent.length, 1);
        const third = (yield* WorkItems.presentThreadNotes(DAVID)).notes.find(
          (note) => note.eventId === "message:r3",
        );
        assert.strictEqual(third!.deliveredMessageId, sent[0]!.messageId);
        WorkItems.setTitleFinderForTests(undefined);
      }),
    ),
  );

  it.effect("review 2 H1: a retried turn start for the same message still carries its notes", () =>
    harness(({ send }) =>
      Effect.gen(function* () {
        yield* send({ message: "worker finished the export" }, { clientRequestId: "r1" });
        // First attempt builds the provider text, then the start fails before the provider reads it
        // (a failed stopped-task read, a provider-thread load failure, a crash), and is retried.
        const first = yield* WorkItems.withTurnContext(DAVID, false, "William: hi", "message:w1");
        assert.include(first, "worker finished the export");
        const retry = yield* WorkItems.withTurnContext(DAVID, false, "William: hi", "message:w1");
        assert.include(retry, "worker finished the export", "the retried start lost the digest");
      }),
    ),
  );

  it.effect(
    "review 2 H1: a start that fails and is retried carries its notes, and later ones",
    () =>
      harness(({ send }) =>
        Effect.gen(function* () {
          yield* send({ message: "export done" }, { clientRequestId: "r1" });
          yield* send({ message: "tests green" }, { clientRequestId: "r2" });
          yield* WorkItems.withTurnContext(DAVID, false, "William: morning", "message:w1");
          // The start fails (a provider-thread load, a crash) and is retried; one more note lands.
          yield* send({ message: "deploy staged" }, { clientRequestId: "r3" });
          const retry = yield* WorkItems.withTurnContext(
            DAVID,
            false,
            "William: morning",
            "message:w1",
          );
          for (const text of ["export done", "tests green", "deploy staged"]) {
            assert.include(retry, text);
          }
          assert.strictEqual(retry.split("export done").length, 2, "each note once");
          // Another message's turn carries none of them.
          assert.notInclude(yield* nextTurn("Heartbeat"), "export done");
          assert.notInclude(
            yield* WorkItems.withTurnContext(DAVID, false, "William: next", "message:w2"),
            "export done",
          );
          const notes = (yield* WorkItems.presentThreadNotes(DAVID)).notes;
          assert.deepStrictEqual(
            notes.map((note) => note.deliveredMessageId),
            ["message:w1", "message:w1", "message:w1"],
          );
        }),
      ),
  );

  it.effect("review 2 M4: a turn that takes the notes while a wake is in flight wins them", () =>
    harness(({ send, sent, duringShellRead }) =>
      Effect.gen(function* () {
        yield* send({ message: "note alpha" }, { clientRequestId: "r1" });
        yield* send({ message: "note beta" }, { clientRequestId: "r2" });
        yield* WorkItems.addItem(WORKER, { title: "Check the export", ownerThreadId: DAVID });
        // The sweep reads the queue, then yields on David's shell; William's turn starts then.
        let turn = "";
        duringShellRead.effect = WorkItems.withTurnContext(
          DAVID,
          false,
          "William: morning",
          "message:w1",
        ).pipe(Effect.tap((text) => Effect.sync(() => void (turn = text))));
        yield* tick(1_000);
        assert.include(turn, "note alpha");
        assert.include(turn, "note beta");
        assert.strictEqual(sent.length, 1, "the item wake still goes");
        assert.strictEqual(sent[0]!.summary, "Assigned W1 Check the export");
        assert.notInclude(sent[0]!.text, "note alpha", "the wake sends only what it claimed");
        const notes = (yield* WorkItems.presentThreadNotes(DAVID)).notes;
        assert.deepStrictEqual(
          notes.map((note) => note.deliveredMessageId),
          ["message:w1", "message:w1"],
        );
      }),
    ),
  );

  it.effect("review 2 H1: a wake's own turn does not repeat the notes its text carries", () =>
    harness(({ send, sent }) =>
      Effect.gen(function* () {
        yield* send({ message: "note alpha" }, { clientRequestId: "r1" });
        yield* WorkItems.addItem(WORKER, { title: "Check the export", ownerThreadId: DAVID });
        yield* tick(1_000);
        assert.strictEqual(sent.length, 1);
        assert.include(sent[0]!.text, "note alpha");
        // A note lands after the wake went out but before its turn starts: that turn takes it.
        yield* send({ message: "note gamma" }, { clientRequestId: "r2" });
        const wakeId = sent[0]!.messageId;
        for (const attempt of [1, 2]) {
          const text = yield* WorkItems.withTurnContext(DAVID, false, sent[0]!.text, wakeId);
          assert.strictEqual(text.split("note alpha").length, 2, `attempt ${attempt}: alpha once`);
          assert.include(text, "note gamma", `attempt ${attempt}: gamma rides`);
        }
      }),
    ),
  );

  it.effect("review 2 M3: waiting notes always show, and no turn's count is split", () =>
    harness(({ send }) =>
      Effect.gen(function* () {
        // An old turn's note, older than everything else.
        yield* send({ message: "old turn note" }, { clientRequestId: "stuck" });
        yield* WorkItems.withTurnContext(DAVID, false, "William: last week", "message:old-turn");
        yield* tick(1_000);
        // Six notes ride one turn, then 98 FYI notes land after them.
        for (let n = 0; n < 6; n++) {
          yield* send({ message: `turn note ${n}` }, { clientRequestId: `t${n}` });
          yield* tick(1_000);
        }
        yield* WorkItems.withTurnContext(DAVID, false, "William: morning", "message:w1");
        for (let n = 0; n < 98; n++) {
          yield* send({ message: `fyi ${n}`, delivery: "fyi" }, { clientRequestId: `f${n}` });
          yield* tick(1_000);
        }
        yield* send({ message: "late waiting" }, { clientRequestId: "late" });
        const page = yield* WorkItems.presentThreadNotes(DAVID);
        assert.isTrue(page.truncated);
        assert.strictEqual(
          page.notes.filter((note) => note.deliveredMessageId === "message:w1").length,
          6,
          "the turn that straddles the cut keeps its count",
        );
        assert.isTrue(
          page.notes.some((note) => note.eventId === "message:late"),
          "waiting shows",
        );
        assert.isFalse(
          page.notes.some((note) => note.eventId === "message:stuck"),
          "past the cut",
        );
        // Older turns are read by the messages on screen.
        const older = yield* WorkItems.presentThreadNotes(DAVID, ["message:old-turn"]);
        assert.deepStrictEqual(
          older.notes.map((note) => note.eventId),
          ["message:stuck"],
        );
      }),
    ),
  );

  it.effect("review 2 M3: a waiting note older than the newest 100 still shows", () =>
    harness(({ send }) =>
      Effect.gen(function* () {
        yield* send({ message: "waiting since Monday" }, { clientRequestId: "old" });
        yield* tick(1_000);
        for (let n = 0; n < 120; n++) {
          yield* send({ message: `fyi ${n}`, delivery: "fyi" }, { clientRequestId: `f${n}` });
          yield* tick(1_000);
        }
        const page = yield* WorkItems.presentThreadNotes(DAVID);
        assert.isTrue(page.truncated);
        assert.strictEqual(page.notes.length, 101);
        assert.isTrue(page.notes.some((note) => note.eventId === "message:old"));
      }),
    ),
  );

  it.effect("review 2 M1: the notes route names wakes that carried William's card answer", () =>
    harness(({ store }) =>
      Effect.gen(function* () {
        const item = yield* WorkItems.addItem(DAVID, { title: "Book it", ownerThreadId: WORKER });
        store.update(item.id, { status: "done", answer: { text: "Yes", at: 1 } }, 1);
        const answered = `${WAKE_MESSAGE_PREFIX}answered`;
        store.putWakeMessage(
          answered,
          JSON.stringify([{ itemId: item.id, reason: { kind: "done", ownerThreadId: WORKER } }]),
          1,
          0,
        );
        const other = yield* WorkItems.addItem(WORKER, { title: "Check", ownerThreadId: DAVID });
        store.putWakeMessage(
          `${WAKE_MESSAGE_PREFIX}plain`,
          JSON.stringify([{ itemId: other.id, reason: { kind: "assigned", from: WORKER } }]),
          1,
          0,
        );
        const page = yield* WorkItems.presentThreadNotes(DAVID);
        assert.deepStrictEqual(page.answerWakeIds, [answered]);
        assert.deepStrictEqual((yield* WorkItems.presentThreadNotes(WORKER)).answerWakeIds, []);
      }),
    ),
  );

  it.effect("outside David's thread, an agent note is delivered as before", () =>
    harness(({ send }) =>
      Effect.gen(function* () {
        setSoulsForTests({});
        assert.strictEqual((yield* send({ message: "hello" })).delivery, "upstream");
      }),
    ),
  );
  it.effect(
    "CLI --author william: his message counts as his, for relays, folds and the agent",
    () =>
      harness(({ send, upstreamSends }) =>
        Effect.gen(function* () {
          // William types to David from the terminal: delivered now, and recorded as his.
          const direct = yield* send(
            { message: "Move my 2pm", mode: "queue" },
            { cliAuthor: "William", clientRequestId: "cli-1" },
          );
          assert.strictEqual(direct.delivery, "upstream");
          assert.strictEqual(WorkItems.messageAuthor("message:cli-1"), WorkItems.WILLIAM_AUTHOR);
          // The web reads it to keep David's answer unfolded.
          const notes = yield* WorkItems.presentThreadNotes(DAVID);
          assert.deepStrictEqual(notes.williamMessageIds, ["message:cli-1"]);
          // David's turn says the message is William's own.
          assert.include(
            yield* WorkItems.withTurnContext(DAVID, false, "Move my 2pm", "message:cli-1"),
            "William sent this himself from the t3 CLI",
          );
          // A worker William drove from the CLI relays to David now, as a run he spoke into does.
          yield* WorkItems.recordMessageAuthor({
            messageId: "m:cli-worker",
            threadId: WORKER,
            author: "william",
          });
          const relay = yield* send(
            { message: "William asks: move the 2pm" },
            { runMessages: [agentMessage("m:cli-worker")] },
          );
          assert.strictEqual(relay.delivery, "upstream");
          // The same run without the flag is an agent's, and batches.
          const agentRun = yield* send(
            { message: "progress" },
            { runMessages: [agentMessage("m:plain-cli")] },
          );
          assert.strictEqual(agentRun.delivery, "batched");
          assert.strictEqual(upstreamSends.length, 2);
        }),
      ),
  );

  it.effect("CLI --author names a script: its notes and messages say who sent them", () =>
    harness(({ send }) =>
      Effect.gen(function* () {
        const held = yield* send(
          { message: "Upstream sync passed", mode: "queue", delivery: "routine" },
          { cliAuthor: "sync-upstream", clientRequestId: "sync-1" },
        );
        assert.strictEqual(held.delivery, "batched");
        const [note] = (yield* WorkItems.presentThreadNotes(DAVID)).notes;
        assert.strictEqual(note!.senderThreadId, null);
        assert.strictEqual(note!.senderLabel, "sync-upstream");
        const turn = yield* nextTurn("Heartbeat");
        assert.include(turn, "[message:sync-1 from sync-upstream]");
        // A delivered-now message carries the label to the agent reading it.
        yield* send(
          { message: "Sync failed", mode: "queue" },
          { cliAuthor: "sync-upstream", clientRequestId: "sync-2" },
        );
        assert.include(
          yield* WorkItems.withTurnContext(DAVID, false, "Sync failed", "message:sync-2"),
          '"sync-upstream" sent this from the t3 CLI, not William',
        );
        assert.deepStrictEqual((yield* WorkItems.presentThreadNotes(DAVID)).williamMessageIds, []);
      }),
    ),
  );

  it.effect("a turn that never ran gives its notes back; one that ran keeps them", () =>
    harness(({ send }) =>
      Effect.gen(function* () {
        yield* send({ message: "first" }, { clientRequestId: "n1" });
        yield* send({ message: "second" }, { clientRequestId: "n2" });
        assert.include(yield* WorkItems.withTurnContext(DAVID, false, "Hi", "m:failed"), "first");
        // The run fails before its provider turn starts: no provider read the notes.
        const failed = (userMessageId: string, startedAt: unknown) =>
          ({
            type: "run.updated",
            payload: { threadId: DAVID, userMessageId, status: "failed", startedAt },
          }) as never;
        yield* requeueIfNeverRan(failed("m:failed", null));
        const waiting = (yield* WorkItems.presentThreadNotes(DAVID)).notes;
        assert.deepStrictEqual(
          waiting.map((note) => note.deliveredMessageId),
          [null, null],
          "never shown as delivered on the failed turn",
        );
        // The thread's next turn carries them, once.
        const next = yield* WorkItems.withTurnContext(DAVID, false, "Again", "m:next");
        assert.include(next, "first");
        assert.include(next, "second");
        // A run that started and then failed did reach the provider: its notes stay delivered.
        yield* requeueIfNeverRan(failed("m:next", "2026-12-17T10:00:00.000Z"));
        const kept = (yield* WorkItems.presentThreadNotes(DAVID)).notes;
        assert.deepStrictEqual(
          kept.map((note) => note.deliveredMessageId),
          ["m:next", "m:next"],
        );
        assert.notInclude(yield* nextTurn("Heartbeat"), "Agent notes");
      }),
    ),
  );

  it.effect("L3: a routine note is raised to now when its work item becomes urgent", () =>
    harness(({ send, sent }) =>
      Effect.gen(function* () {
        // The worker asked David for W1; its first wake goes at once, as an assignment does.
        yield* WorkItems.addItem(WORKER, { title: "Ship the export", ownerThreadId: DAVID });
        yield* tick(1_000);
        assert.strictEqual(sent.length, 1);
        // A routine progress note about it waits, while W1 has no deadline.
        assert.strictEqual(
          (yield* send({ message: "export 80% done" }, { clientRequestId: "p1" })).delivery,
          "batched",
        );
        yield* tick(HOUR);
        assert.strictEqual(sent.length, 1, "not urgent: the note waits");
        // W1's deadline comes: the note goes now, in a wake of its own.
        yield* WorkItems.updateItem(DAVID, "W1", { deadline: "1970-01-01" });
        yield* tick(1_000);
        const wake = sent.filter((message) => message.threadId === DAVID).at(-1)!;
        assert.strictEqual(sent.length, 2);
        assert.include(wake.text, "export 80% done");
        assert.include(wake.summary ?? "", "1 agent note");
        assert.isNotNull(WorkItems.filedNote("message:p1")!.promotedAt);
        const [note] = (yield* WorkItems.presentThreadNotes(DAVID)).notes;
        assert.isTrue(note!.promoted);
        assert.strictEqual(note!.deliveredMessageId, wake.messageId);
        // A note about an urgent item is raised as soon as it is filed.
        yield* send({ message: "export done" }, { clientRequestId: "p2" });
        yield* tick(1_000);
        assert.strictEqual(sent.length, 3);
        assert.include(sent[2]!.text, "export done");
      }),
    ),
  );
});

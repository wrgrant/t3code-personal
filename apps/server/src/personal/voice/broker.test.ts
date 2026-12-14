import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { type CallSnapshot, makeVoiceBroker, type VoiceDispatch } from "./broker.ts";
import { DELEGATION_WAIT_MS, IDLE_HANGUP_MS, PROGRESS_EVERY_MS } from "./callSession.ts";
import type { VoiceEngine, VoiceEngineEvent } from "./engine.ts";
import { initialRelayState, type RelayState } from "./relay.ts";
import type { CallUsageReading } from "./usageSummary.ts";

/** A voice engine that records what the broker tells it and lets the test speak for OpenAI. */
function fakeEngine(
  options: { name?: string; needsApiKey?: boolean; readings?: CallUsageReading[] } = {},
) {
  const readings = [...(options.readings ?? [])];
  const said: Array<{ text: string; delegationId: string | null }> = [];
  const instructions: string[] = [];
  const starts: Array<{ apiKey: string; sdpOffer: string }> = [];
  let closed = 0;
  let emit: (event: VoiceEngineEvent, eventId?: string) => void = () => undefined;
  const engine: VoiceEngine = {
    name: options.name ?? "fake-live",
    needsApiKey: options.needsApiKey ?? true,
    start: ({ apiKey, sdpOffer }) =>
      Effect.sync(() => {
        starts.push({ apiKey: apiKey ?? "", sdpOffer });
        return {
          id: `live_${starts.length}`,
          sdpAnswer: "v=0 answer",
          attach: (onEvent) =>
            Effect.sync(() => {
              emit = (event, eventId) => onEvent(event, eventId);
            }),
          say: (text, delegationId) => said.push({ text, delegationId }),
          instruct: (text) => instructions.push(text),
          ...(options.readings === undefined
            ? {}
            : { readUsage: () => Effect.sync(() => readings.shift() ?? null) }),
          close: () => {
            closed++;
          },
        };
      }),
  };
  return {
    engine,
    said,
    instructions,
    starts,
    closed: () => closed,
    emit: (event: VoiceEngineEvent, eventId?: string) => emit(event, eventId),
  };
}

const threadEvent = (type: string, payload: Record<string, unknown>, threadId = "thread-1") =>
  ({ type, threadId, payload }) as unknown as OrchestrationV2DomainEvent;

const setup = (
  options: {
    relay?: RelayState | null;
    apiKey?: string | null;
    engine?: Parameters<typeof fakeEngine>[0];
  } = {},
) =>
  Effect.gen(function* () {
    const fake = fakeEngine(options.engine);
    const posted: Array<{ threadId: string; callId: string; text: string }> = [];
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const dispatched: VoiceDispatch[] = [];
    const records: CallSnapshot[] = [];
    const broker = makeVoiceBroker({
      engines: { openai: fake.engine },
      apiKey: Effect.succeed(options.apiKey === undefined ? "sk-test" : options.apiKey),
      initialRelay: () =>
        Effect.succeed(options.relay === undefined ? initialRelayState : options.relay),
      threadEvents: Stream.fromQueue(events),
      dispatch: (command) => Effect.sync(() => (dispatched.push(command), true)),
      saveRecord: (snapshot) => Effect.sync(() => void records.push(snapshot)),
      postUsage: (threadId, callId, text) =>
        Effect.sync(() => void posted.push({ threadId, callId, text })),
      usageTimeZone: "America/Chicago",
    });
    // Lets the call's fiber take what was just offered.
    const settle = Effect.gen(function* () {
      for (let turn = 0; turn < 3; turn++) {
        yield* TestClock.adjust("10 millis");
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
      }
    });
    const speak = (words: string, delegationId: string, endMs: number) =>
      Effect.gen(function* () {
        fake.emit(
          { type: "input-transcript", delta: words, startMs: endMs - 1000, endMs },
          `in-${delegationId}`,
        );
        fake.emit({ type: "delegation", id: delegationId, offsetMs: endMs }, `del-${delegationId}`);
        yield* settle;
      });
    return { fake, events, dispatched, records, posted, broker, settle, speak };
  });

describe("voice call broker", () => {
  it.effect("starts a call with the server key and returns only the SDP answer", () =>
    Effect.gen(function* () {
      const { broker, fake } = yield* setup();
      const started = yield* broker.start("thread-1", "v=0 offer", "openai");
      assert.deepStrictEqual(started, { callId: "live_1", sdpAnswer: "v=0 answer" });
      assert.deepStrictEqual(fake.starts, [{ apiKey: "sk-test", sdpOffer: "v=0 offer" }]);
      // One call at a time.
      const second = yield* broker.start("thread-1", "v=0 offer", "openai").pipe(Effect.flip);
      assert.strictEqual(second.reason, "busy");
    }),
  );

  it.effect("refuses without a key or a thread", () =>
    Effect.gen(function* () {
      const noKey = yield* setup({ apiKey: null });
      assert.strictEqual(
        (yield* noKey.broker.start("t", "o", "openai").pipe(Effect.flip)).reason,
        "no-key",
      );
      const noThread = yield* setup({ relay: null });
      assert.strictEqual(
        (yield* noThread.broker.start("t", "o", "openai").pipe(Effect.flip)).reason,
        "no-thread",
      );
      assert.strictEqual(noKey.fake.starts.length + noThread.fake.starts.length, 0);
    }),
  );

  it.effect("delegates what William said into the thread once, even when replayed", () =>
    Effect.gen(function* () {
      const { broker, fake, dispatched, speak, settle } = yield* setup();
      yield* broker.start("thread-1", "offer", "openai");
      yield* speak("Add a test for the parser.", "del_1", 4_000);
      // GPT-Live's attach replays recent events with the same ids.
      fake.emit({ type: "delegation", id: "del_1", offsetMs: 4_000 }, "del-del_1");
      yield* settle;
      assert.strictEqual(dispatched.length, 1);
      const command = dispatched[0];
      assert.strictEqual(command?.type, "message.dispatch");
      if (command?.type !== "message.dispatch") return;
      assert.strictEqual(command.text, "Add a test for the parser.");
      assert.strictEqual(command.commandId, "personal-voice:live_1:del_1");
      assert.strictEqual(command.createdBy, "user");
      assert.deepStrictEqual(fake.said.at(-1), {
        text: "Sent to the agent.",
        delegationId: "del_1",
      });
    }),
  );

  it.effect("waits briefly for the words behind a delegation", () =>
    Effect.gen(function* () {
      const { broker, fake, dispatched, settle } = yield* setup();
      yield* broker.start("thread-1", "offer", "openai");
      fake.emit({ type: "delegation", id: "del_1", offsetMs: 5_000 }, "e1");
      yield* settle;
      assert.strictEqual(dispatched.length, 0);
      fake.emit(
        { type: "input-transcript", delta: "Run the tests", startMs: 4000, endMs: 5000 },
        "e2",
      );
      yield* settle;
      assert.strictEqual((dispatched[0] as { text?: string }).text, "Run the tests");
      // A delegation whose words never come is answered, not sent.
      fake.emit({ type: "delegation", id: "del_2", offsetMs: 9_000 }, "e3");
      yield* TestClock.adjust(DELEGATION_WAIT_MS + 300);
      assert.strictEqual(dispatched.length, 1);
      assert.strictEqual(fake.said.at(-1)?.text, "Sorry, I didn't catch that.");
    }),
  );

  it.effect("speaks the agent's reply and relays an approval answered by voice", () =>
    Effect.gen(function* () {
      const { broker, fake, events, dispatched, speak, settle } = yield* setup();
      yield* broker.start("thread-1", "offer", "openai");
      yield* Queue.offer(events, threadEvent("run.updated", { id: "run-1", status: "running" }));
      yield* Queue.offer(
        events,
        threadEvent("turn-item.updated", {
          type: "approval_request",
          requestId: "req-1",
          requestKind: "command",
          prompt: "Delete the build folder",
        }),
      );
      // Another thread's events never reach this call.
      yield* Queue.offer(
        events,
        threadEvent(
          "message.updated",
          { id: "x", role: "assistant", text: "Other", streaming: false },
          "thread-2",
        ),
      );
      yield* settle;
      assert.match(fake.said.at(-1)?.text ?? "", /needs approval: Delete the build folder/);
      assert.strictEqual(fake.instructions.length, 1);
      yield* speak("Yes, approve it.", "del_9", 8_000);
      const respond = dispatched.at(-1);
      assert.strictEqual(respond?.type, "runtime-request.respond");
      if (respond?.type !== "runtime-request.respond") return;
      assert.strictEqual(respond.requestId, "req-1");
      assert.strictEqual(respond.decision, "accept");
      assert.strictEqual(fake.said.at(-1)?.text, "Approved.");
      yield* Queue.offer(
        events,
        threadEvent("message.updated", {
          id: "m1",
          role: "assistant",
          text: "Deleted it. Build is clean now.",
          streaming: false,
        }),
      );
      yield* settle;
      assert.deepStrictEqual(fake.said.at(-1), {
        text: "Deleted it. Build is clean now.",
        delegationId: "del_9",
      });
    }),
  );

  it.effect("interrupts a working agent on stop", () =>
    Effect.gen(function* () {
      const { broker, events, dispatched, speak, settle } = yield* setup();
      yield* broker.start("thread-1", "offer", "openai");
      yield* Queue.offer(events, threadEvent("run.updated", { id: "run-7", status: "running" }));
      yield* settle;
      yield* speak("Stop.", "del_3", 3_000);
      assert.deepStrictEqual(
        dispatched.map((command) => command.type),
        ["run.interrupt"],
      );
      assert.strictEqual((dispatched[0] as { runId?: string }).runId, "run-7");
    }),
  );

  it.effect("says it's still working, then hangs up after three idle minutes", () =>
    Effect.gen(function* () {
      const { broker, fake, events, records, settle } = yield* setup();
      yield* broker.start("thread-1", "offer", "openai");
      yield* Queue.offer(events, threadEvent("run.updated", { id: "run-1", status: "running" }));
      yield* settle;
      yield* TestClock.adjust(PROGRESS_EVERY_MS + 500);
      assert.strictEqual(fake.said.at(-1)?.text, "Still working.");
      // A working agent keeps the call open well past the idle limit.
      yield* TestClock.adjust(IDLE_HANGUP_MS + 1_000);
      assert.strictEqual(fake.closed(), 0);
      yield* Queue.offer(events, threadEvent("run.updated", { id: "run-1", status: "completed" }));
      yield* settle;
      yield* TestClock.adjust(IDLE_HANGUP_MS + 1_000);
      assert.strictEqual(fake.closed(), 1);
      assert.strictEqual(records[0]?.endReason, "idle");
      assert.isFalse((yield* broker.get("live_1"))?.live ?? true);
    }),
  );

  it.effect("hangs up on request, closes the session and keeps a transcript record", () =>
    Effect.gen(function* () {
      const { broker, fake, records, speak } = yield* setup();
      yield* broker.start("thread-1", "offer", "openai");
      yield* speak("Hello there", "del_1", 2_000);
      assert.isTrue(yield* broker.hangup("live_1"));
      assert.strictEqual(fake.closed(), 1);
      assert.strictEqual(records.length, 1);
      assert.strictEqual(records[0]?.endReason, "hung-up");
      assert.deepStrictEqual(
        records[0]?.transcript.map((line) => line.speaker),
        ["you", "call"],
      );
      assert.isFalse(yield* broker.hangup("live_missing"));
      // A new call can start once the last one ended.
      assert.strictEqual((yield* broker.start("thread-1", "offer", "openai")).callId, "live_2");
    }),
  );

  describe("usage row", () => {
    const weekly = (usedPercent: number): CallUsageReading => ({
      windows: [
        {
          id: "primary",
          label: "Weekly",
          usedPercent,
          resetsAt: "2026-12-19T04:27:59.000Z",
        },
      ],
      realtimeTokens: null,
    });

    it.effect("posts a Codex call's length and the plan's change once it ends", () =>
      Effect.gen(function* () {
        const { broker, posted, records, settle } = yield* setup({
          engine: {
            name: "codex-subscription",
            needsApiKey: false,
            readings: [weekly(28), weekly(29.4)],
          },
        });
        yield* broker.start("thread-1", "offer", "openai");
        yield* settle;
        yield* TestClock.adjust("132 seconds");
        assert.isTrue(yield* broker.hangup("live_1"));
        assert.strictEqual(records.length, 1);
        assert.deepStrictEqual(posted, [
          {
            threadId: "thread-1",
            callId: "live_1",
            text:
              "Voice call 2m 12s · Codex subscription · Weekly 28% → 29%, resets Fri, Dec 18, " +
              "10:27 PM · ended: hung up",
          },
        ]);
      }),
    );

    it.effect("says a local call was free", () =>
      Effect.gen(function* () {
        const { broker, posted, settle } = yield* setup({
          engine: { name: "local", needsApiKey: false },
        });
        yield* broker.start("thread-1", "offer", "openai");
        yield* settle;
        yield* TestClock.adjust("65 seconds");
        yield* broker.hangup("live_1");
        assert.strictEqual(posted[0]?.text, "Voice call 1m 05s · local, free · ended: hung up");
      }),
    );

    it.effect("still posts when the voice fails, with the error", () =>
      Effect.gen(function* () {
        const { broker, fake, posted, settle } = yield* setup({
          engine: { name: "codex-subscription", needsApiKey: false, readings: [weekly(40)] },
        });
        yield* broker.start("thread-1", "offer", "openai");
        yield* settle;
        yield* TestClock.adjust("30 seconds");
        fake.emit({ type: "error", message: "Codex app-server exited" });
        fake.emit({ type: "closed", reason: "codex-exited" });
        yield* settle;
        assert.strictEqual(fake.closed(), 1);
        assert.strictEqual(
          posted[0]?.text,
          "Voice call 0m 30s · Codex subscription · Weekly 40% (start only), resets Fri, " +
            "Dec 18, 10:27 PM · ended: voice closed · error: Codex app-server exited",
        );
      }),
    );
  });
});

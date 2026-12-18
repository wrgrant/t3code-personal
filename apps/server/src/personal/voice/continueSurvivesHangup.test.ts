import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeVoiceBroker, POST_HANGUP_WATCH_MS, type VoiceDispatch } from "./broker.ts";
import { DEFAULT_END_OF_TURN_MS, FOLLOW_UP_PREFIX } from "./callSession.ts";
import type { VoiceEngine, VoiceEngineEvent } from "./engine.ts";
import { isFastCall, resetFastTurns, turnModelSelection } from "./fastTurn.ts";
import { initialRelayState, type RelayState } from "./relay.ts";

const EFFORT_DESCRIPTOR = {
  id: "reasoningEffort",
  label: "Reasoning",
  type: "select" as const,
  options: [
    { id: "low", label: "Low" },
    { id: "high", label: "High", isDefault: true },
  ],
};

const SELECTION = { instanceId: "codex", model: "gpt-6.2-sol" } as never;

function fakeEngine() {
  const said: Array<{ text: string; delegationId: string | null }> = [];
  let starts = 0;
  let closed = 0;
  const channels: Array<(event: VoiceEngineEvent, eventId?: string) => void> = [];
  const engine: VoiceEngine = {
    name: "fake-live",
    needsApiKey: true,
    finalTranscripts: false,
    start: () =>
      Effect.sync(() => {
        starts += 1;
        return {
          id: `live_${starts}`,
          sdpAnswer: "v=0 answer",
          attach: (onEvent) =>
            Effect.sync(() => {
              channels.push((event, eventId) => onEvent(event, eventId));
            }),
          say: (text, delegationId) => said.push({ text, delegationId }),
          instruct: () => undefined,
          close: () => {
            closed += 1;
          },
        };
      }),
  };
  return {
    engine,
    said,
    closed: () => closed,
    emit: (event: VoiceEngineEvent, eventId?: string) => channels.at(-1)?.(event, eventId),
  };
}

const threadEvent = (type: string, payload: Record<string, unknown>, threadId = "thread-1") =>
  ({ type, threadId, payload }) as unknown as OrchestrationV2DomainEvent;

const setup = (
  options: {
    fastAnswers?: boolean;
    dispatch?: (command: VoiceDispatch) => Effect.Effect<boolean>;
    relays?: Record<string, RelayState>;
  } = {},
) =>
  Effect.gen(function* () {
    const fake = fakeEngine();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const dispatched: VoiceDispatch[] = [];
    const relays = options.relays ?? {
      "thread-1": initialRelayState,
      "thread-2": initialRelayState,
    };
    const broker = makeVoiceBroker({
      engines: { openai: fake.engine },
      apiKey: Effect.succeed("sk-test"),
      initialRelay: (threadId) => Effect.succeed(relays[threadId] ?? null),
      threadTitle: (threadId) =>
        Effect.succeed(threadId === "thread-1" ? "Thread One" : "Thread Two"),
      threadEvents: Stream.fromQueue(events),
      dispatch: (command) => {
        if (options.dispatch !== undefined) return options.dispatch(command);
        return Effect.sync(() => {
          dispatched.push(command);
          return true;
        });
      },
      saveRecord: () => Effect.void,
      fastAnswers: Effect.succeed(options.fastAnswers ?? true),
      descriptors: Effect.succeed(() => [EFFORT_DESCRIPTOR]),
    });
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
        yield* TestClock.adjust(DEFAULT_END_OF_TURN_MS + 300);
        yield* settle;
      });
    return { fake, events, dispatched, broker, settle, speak };
  });

describe("W127: [[continue: ...]] handoff survives hanging up the voice call", () => {
  it.effect(
    "Case A: dispatches [[continue]] detached when emitted simultaneously with hang-up and restores full effort",
    () =>
      Effect.gen(function* () {
        resetFastTurns();
        const gate = Deferred.makeUnsafe<void>();
        const dispatched: VoiceDispatch[] = [];
        const { broker, fake, events, speak, settle } = yield* setup({
          fastAnswers: true,
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.commandId.includes(":continue-")) {
                // Slow async dispatch: hangup must NOT interrupt or cancel it.
                yield* Deferred.await(gate);
              }
              dispatched.push(command);
              return true;
            }),
        });

        yield* broker.start("thread-1", "offer", "openai");
        yield* speak("Fix the voice broker bug.", "del_1", 4_000);
        const spoken = dispatched[0];
        assert.strictEqual(spoken?.type, "message.dispatch");
        if (spoken?.type !== "message.dispatch") return;

        // Simulate the spoken turn running at lowered effort.
        assert.deepStrictEqual(
          turnModelSelection("thread-1", spoken.messageId, SELECTION).options,
          [{ id: "reasoningEffort", value: "low" }],
        );

        yield* Queue.offer(
          events,
          threadEvent("run.created", {
            id: "run-1",
            status: "running",
            userMessageId: spoken.messageId,
          }),
        );
        yield* settle;

        // Emit [[continue]] and hang up simultaneously (no settle between them).
        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m1",
            runId: "run-1",
            role: "assistant",
            text: "I'll fix that right now.\n[[continue: Fix W127 in broker.ts and run tests]]",
            streaming: false,
          }),
        );
        yield* broker.hangup("live_1");

        // Audio/call mode ended promptly even though the detached dispatch is still waiting on `gate`.
        assert.strictEqual(fake.closed(), 1);
        assert.isFalse(isFastCall("thread-1"));

        // Unblock the detached continue dispatch and verify it completes.
        Deferred.doneUnsafe(gate, Effect.void);
        yield* settle;

        const continues = dispatched.filter((cmd) => cmd.commandId.includes(":continue-"));
        assert.strictEqual(continues.length, 1);
        const follow = continues[0];
        assert.strictEqual(follow?.type, "message.dispatch");
        if (follow?.type !== "message.dispatch") return;
        assert.strictEqual(follow.commandId, "personal-voice:live_1:continue-m1");
        assert.deepStrictEqual(follow.dispatchMode, { type: "queue_after_active" });
        assert.strictEqual(follow.text, `${FOLLOW_UP_PREFIX}Fix W127 in broker.ts and run tests`);
        // Follow-up explicitly restores full effort instead of inheriting "low".
        assert.deepStrictEqual(
          turnModelSelection("thread-1", follow.messageId, SELECTION).options,
          [{ id: "reasoningEffort", value: "high" }],
        );

        // Complete the run so watcher cleans up.
        yield* Queue.offer(
          events,
          threadEvent("run.updated", { id: "run-1", status: "completed" }),
        );
        yield* settle;
      }),
  );

  it.effect(
    "Case B: hanging up while an already-dispatched [[continue]] run is in flight never interrupts it",
    () =>
      Effect.gen(function* () {
        resetFastTurns();
        const { broker, fake, events, dispatched, speak, settle } = yield* setup({
          fastAnswers: true,
        });

        yield* broker.start("thread-1", "offer", "openai");
        yield* speak("Send the summary email.", "del_1", 4_000);
        yield* Queue.offer(
          events,
          threadEvent("run.created", {
            id: "run-1",
            status: "running",
            userMessageId: "personal-voice:live_1:del_1",
          }),
        );
        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m1",
            runId: "run-1",
            role: "assistant",
            text: "I'll send it.\n[[continue: Send the summary email to the team]]",
            streaming: false,
          }),
        );
        yield* Queue.offer(
          events,
          threadEvent("run.updated", { id: "run-1", status: "completed" }),
        );
        yield* settle;

        const follow = dispatched.find((cmd) => cmd.commandId.includes(":continue-"));
        assert.strictEqual(follow?.type, "message.dispatch");
        if (follow?.type !== "message.dispatch") return;

        // The full-effort continuation run is now in flight.
        yield* Queue.offer(
          events,
          threadEvent("run.created", {
            id: "run-2",
            status: "running",
            userMessageId: follow.messageId,
          }),
        );
        yield* settle;

        // William hangs up while run-2 is running.
        yield* broker.hangup("live_1");
        yield* settle;

        assert.strictEqual(fake.closed(), 1);
        assert.isFalse(isFastCall("thread-1"));
        // Hang-up must NEVER dispatch run.interrupt.
        assert.strictEqual(dispatched.filter((cmd) => cmd.type === "run.interrupt").length, 0);
      }),
  );

  it.effect(
    "Case C: hanging up while low-effort voice turn is still running still catches [[continue]] seconds later",
    () =>
      Effect.gen(function* () {
        resetFastTurns();
        const { broker, fake, events, dispatched, speak, settle } = yield* setup({
          fastAnswers: true,
        });

        yield* broker.start("thread-1", "offer", "openai");
        yield* speak("Refactor the cache module.", "del_1", 4_000);
        const spoken = dispatched[0];
        assert.strictEqual(spoken?.type, "message.dispatch");
        if (spoken?.type !== "message.dispatch") return;

        assert.deepStrictEqual(
          turnModelSelection("thread-1", spoken.messageId, SELECTION).options,
          [{ id: "reasoningEffort", value: "low" }],
        );

        yield* Queue.offer(
          events,
          threadEvent("run.created", {
            id: "run-1",
            status: "running",
            userMessageId: spoken.messageId,
          }),
        );
        // Agent streams a quick spoken sentence, William hears it and hangs up before the final message!
        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m1",
            runId: "run-1",
            role: "assistant",
            text: "Got it, I'll refactor the cache module.",
            streaming: true,
          }),
        );
        yield* settle;

        yield* broker.hangup("live_1");
        assert.strictEqual(fake.closed(), 1);
        assert.isFalse(isFastCall("thread-1"));
        assert.strictEqual((yield* broker.get("live_1"))?.live, false);

        // 5 seconds after hang-up, the low-effort run finishes with [[continue: ...]].
        yield* TestClock.adjust("5 seconds");
        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m1",
            runId: "run-1",
            role: "assistant",
            text: "Got it, I'll refactor the cache module.\n[[continue: Refactor cache.ts and add unit tests]]",
            streaming: false,
          }),
        );
        yield* Queue.offer(
          events,
          threadEvent("run.updated", { id: "run-1", status: "completed" }),
        );
        yield* settle;

        const continues = dispatched.filter((cmd) => cmd.commandId.includes(":continue-"));
        assert.strictEqual(continues.length, 1);
        const follow = continues[0];
        assert.strictEqual(follow?.type, "message.dispatch");
        if (follow?.type !== "message.dispatch") return;
        assert.strictEqual(follow.threadId, "thread-1");
        assert.strictEqual(follow.commandId, "personal-voice:live_1:continue-m1");
        assert.strictEqual(follow.text, `${FOLLOW_UP_PREFIX}Refactor cache.ts and add unit tests`);
        assert.deepStrictEqual(
          turnModelSelection("thread-1", follow.messageId, SELECTION).options,
          [{ id: "reasoningEffort", value: "high" }],
        );

        // Once run-1 reached a terminal state, the watcher cleaned up and ignores later unrelated events.
        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m-later",
            runId: "run-1",
            role: "assistant",
            text: "[[continue: should not fire after watcher stopped]]",
            streaming: false,
          }),
        );
        yield* settle;
        assert.strictEqual(
          dispatched.filter((cmd) => cmd.commandId.includes(":continue-")).length,
          1,
        );
      }),
  );

  it.effect(
    "Case C (early hang-up): catches [[continue]] even when William hangs up before run.created arrives",
    () =>
      Effect.gen(function* () {
        resetFastTurns();
        const { broker, events, dispatched, speak, settle } = yield* setup({
          fastAnswers: true,
        });

        yield* broker.start("thread-1", "offer", "openai");
        yield* speak("Update the release notes.", "del_1", 4_000);
        // Hang up immediately before run.created arrives.
        yield* broker.hangup("live_1");

        yield* TestClock.adjust("1 second");
        yield* Queue.offer(
          events,
          threadEvent("run.created", {
            id: "run-early",
            status: "running",
            userMessageId: "personal-voice:live_1:del_1",
          }),
        );
        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m-early",
            runId: "run-early",
            role: "assistant",
            text: "On it.\n[[continue: Update CHANGELOG.md with W127]]",
            streaming: false,
          }),
        );
        yield* Queue.offer(
          events,
          threadEvent("run.updated", { id: "run-early", status: "completed" }),
        );
        yield* settle;

        const continues = dispatched.filter((cmd) => cmd.commandId.includes(":continue-"));
        assert.strictEqual(continues.length, 1);
        assert.strictEqual(continues[0]?.commandId, "personal-voice:live_1:continue-m-early");
      }),
  );

  it.effect(
    "Case C (W124 background thread): catches [[continue]] from a previously visited thread both during call and after hang-up",
    () =>
      Effect.gen(function* () {
        resetFastTurns();
        const { broker, events, dispatched, speak, settle } = yield* setup({
          fastAnswers: true,
        });

        yield* broker.start("thread-1", "offer", "openai");
        yield* speak("Patch thread one.", "del_1", 4_000);
        yield* Queue.offer(
          events,
          threadEvent(
            "run.created",
            {
              id: "run-bg-1",
              status: "running",
              userMessageId: "personal-voice:live_1:del_1",
            },
            "thread-1",
          ),
        );
        yield* settle;

        // Switch call to thread-2 while thread-1's fast turn is still running.
        yield* broker.switchThread("live_1", "thread-2", "sidebar");
        // Also start a fast turn on thread-2.
        yield* speak("Patch thread two.", "del_2", 9_000);
        yield* Queue.offer(
          events,
          threadEvent(
            "run.created",
            {
              id: "run-active-2",
              status: "running",
              userMessageId: "personal-voice:live_1:del_2",
            },
            "thread-2",
          ),
        );
        yield* settle;

        // Hang up while BOTH background thread-1 and active thread-2 have in-flight fast turns.
        yield* broker.hangup("live_1");

        // Seconds later, background thread-1 emits [[continue]] and completes.
        yield* TestClock.adjust("3 seconds");
        yield* Queue.offer(
          events,
          threadEvent(
            "message.updated",
            {
              id: "m-bg-1",
              runId: "run-bg-1",
              role: "assistant",
              text: "I'll patch thread one.\n[[continue: Apply patch to thread one]]",
              streaming: false,
            },
            "thread-1",
          ),
        );
        yield* Queue.offer(
          events,
          threadEvent("run.updated", { id: "run-bg-1", status: "completed" }, "thread-1"),
        );

        // And active thread-2 also emits [[continue]] and completes.
        yield* Queue.offer(
          events,
          threadEvent(
            "message.updated",
            {
              id: "m-active-2",
              runId: "run-active-2",
              role: "assistant",
              text: "I'll patch thread two.\n[[continue: Apply patch to thread two]]",
              streaming: false,
            },
            "thread-2",
          ),
        );
        yield* Queue.offer(
          events,
          threadEvent("run.updated", { id: "run-active-2", status: "completed" }, "thread-2"),
        );
        yield* settle;

        const continues = dispatched.filter((cmd) => cmd.commandId.includes(":continue-"));
        assert.strictEqual(continues.length, 2);
        const bgCmd = continues.find((cmd) => cmd.threadId === "thread-1");
        const activeCmd = continues.find((cmd) => cmd.threadId === "thread-2");
        assert.isDefined(bgCmd);
        assert.isDefined(activeCmd);
        assert.strictEqual(bgCmd?.commandId, "personal-voice:live_1:continue-m-bg-1");
        assert.strictEqual(activeCmd?.commandId, "personal-voice:live_1:continue-m-active-2");
      }),
  );

  it.effect(
    "Idempotency: never dispatches the same [[continue]] twice even if replayed across hang-up",
    () =>
      Effect.gen(function* () {
        resetFastTurns();
        const { broker, events, dispatched, speak, settle } = yield* setup({
          fastAnswers: true,
        });

        yield* broker.start("thread-1", "offer", "openai");
        yield* speak("Check the build.", "del_1", 4_000);
        yield* Queue.offer(
          events,
          threadEvent("run.created", {
            id: "run-1",
            status: "running",
            userMessageId: "personal-voice:live_1:del_1",
          }),
        );
        // Emitted while the call is still live (and run-1 hasn't finished yet).
        const continueMsg = threadEvent("message.updated", {
          id: "m-dup",
          runId: "run-1",
          role: "assistant",
          text: "On it.\n[[continue: Run full build check]]",
          streaming: false,
        });
        yield* Queue.offer(events, continueMsg);
        yield* settle;

        // Hang up while run-1 is still live, then replay the exact same message to the watcher.
        yield* broker.hangup("live_1");
        yield* Queue.offer(events, continueMsg);
        yield* Queue.offer(
          events,
          threadEvent("run.updated", { id: "run-1", status: "completed" }),
        );
        yield* settle;

        const continues = dispatched.filter((cmd) => cmd.commandId.includes(":continue-"));
        assert.strictEqual(continues.length, 1);
      }),
  );

  it.effect(
    "Bounded cleanup: post-hangup watcher times out if a run never terminates, and normal hang-up leaves no watcher",
    () =>
      Effect.gen(function* () {
        resetFastTurns();
        const { broker, events, dispatched, speak, settle } = yield* setup({
          fastAnswers: true,
        });

        // 1. Call with an in-flight fast turn that never terminates → watcher expires after POST_HANGUP_WATCH_MS.
        yield* broker.start("thread-1", "offer", "openai");
        yield* speak("Start something that stalls.", "del_1", 4_000);
        yield* Queue.offer(
          events,
          threadEvent("run.created", {
            id: "run-stall",
            status: "running",
            userMessageId: "personal-voice:live_1:del_1",
          }),
        );
        yield* settle;
        yield* broker.hangup("live_1");

        yield* TestClock.adjust(POST_HANGUP_WATCH_MS + 1_000);
        yield* settle;

        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m-too-late",
            runId: "run-stall",
            role: "assistant",
            text: "[[continue: Too late after watcher timeout]]",
            streaming: false,
          }),
        );
        yield* settle;
        assert.strictEqual(
          dispatched.filter((cmd) => cmd.commandId.includes(":continue-")).length,
          0,
        );

        // 2. Normal hang-up with no in-flight fast turn → immediate clean shutdown, no watcher active.
        yield* broker.start("thread-1", "offer", "openai");
        yield* broker.hangup("live_2");
        assert.isFalse(isFastCall("thread-1"));
        assert.strictEqual((yield* broker.get("live_2"))?.live, false);
      }),
  );

  it.effect(
    "W124 live call: background thread emitting [[continue]] while call is on another thread dispatches to the background thread",
    () =>
      Effect.gen(function* () {
        resetFastTurns();
        const { broker, events, dispatched, speak, settle } = yield* setup({
          fastAnswers: true,
        });

        yield* broker.start("thread-1", "offer", "openai");
        yield* speak("Draft the email on thread one.", "del_1", 4_000);
        yield* Queue.offer(
          events,
          threadEvent(
            "run.created",
            {
              id: "run-bg-live",
              status: "running",
              userMessageId: "personal-voice:live_1:del_1",
            },
            "thread-1",
          ),
        );
        yield* settle;

        yield* broker.switchThread("live_1", "thread-2", "sidebar");
        yield* Queue.offer(
          events,
          threadEvent(
            "message.updated",
            {
              id: "m-bg-live",
              runId: "run-bg-live",
              role: "assistant",
              text: "I'll draft that email.\n[[continue: Draft and send email on thread one]]",
              streaming: false,
            },
            "thread-1",
          ),
        );
        yield* Queue.offer(
          events,
          threadEvent("run.updated", { id: "run-bg-live", status: "completed" }, "thread-1"),
        );
        yield* settle;

        const continues = dispatched.filter((cmd) => cmd.commandId.includes(":continue-"));
        assert.strictEqual(continues.length, 1);
        assert.strictEqual(continues[0]?.threadId, "thread-1");
        assert.strictEqual(continues[0]?.commandId, "personal-voice:live_1:continue-m-bg-live");
        yield* broker.hangup("live_1");
      }),
  );

  it.effect(
    "Grace window: catches [[continue]] if run.updated (completed) arrives just before final message.updated",
    () =>
      Effect.gen(function* () {
        resetFastTurns();
        const { broker, events, dispatched, speak, settle } = yield* setup({
          fastAnswers: true,
        });

        yield* broker.start("thread-1", "offer", "openai");
        yield* speak("Run the migration.", "del_1", 4_000);
        yield* Queue.offer(
          events,
          threadEvent("run.created", {
            id: "run-race",
            status: "running",
            userMessageId: "personal-voice:live_1:del_1",
          }),
        );
        yield* settle;
        yield* broker.hangup("live_1");

        // Run reports completed BEFORE its final message arrives.
        yield* Queue.offer(
          events,
          threadEvent("run.updated", { id: "run-race", status: "completed" }),
        );
        yield* settle;
        yield* TestClock.adjust("500 millis");
        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m-race",
            runId: "run-race",
            role: "assistant",
            text: "Starting migration.\n[[continue: Run database migration safely]]",
            streaming: false,
          }),
        );
        yield* settle;

        const continues = dispatched.filter((cmd) => cmd.commandId.includes(":continue-"));
        assert.strictEqual(continues.length, 1);
        assert.strictEqual(continues[0]?.commandId, "personal-voice:live_1:continue-m-race");
      }),
  );
});

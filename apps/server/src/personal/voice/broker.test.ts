import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  type CallSnapshot,
  continuedLine,
  makeVoiceBroker,
  READY_FALLBACK_MS,
  READY_SETTLE_MS,
  type VoiceDispatch,
} from "./broker.ts";
import {
  DEFAULT_END_OF_TURN_MS,
  DELEGATION_WAIT_MS,
  IDLE_HANGUP_MS,
  JOIN_TRAILING_MS,
  PROGRESS_EVERY_MS,
} from "./callSession.ts";
import type { VoiceEngine, VoiceEngineEvent } from "./engine.ts";
import { DYNAMIC_UNFINISHED_MS } from "@t3tools/shared/personal/voiceCall";
import { isFastCall, resetFastTurns, turnModelSelection } from "./fastTurn.ts";
import { initialRelayState, type RelayState } from "./relay.ts";
import type { VoiceBrain } from "./voiceBrain.ts";

const EFFORT_DESCRIPTOR = {
  id: "reasoningEffort",
  label: "Reasoning",
  type: "select" as const,
  options: [
    { id: "low", label: "Low" },
    { id: "high", label: "High", isDefault: true },
  ],
};

/** A voice engine that records what the broker tells it and lets the test speak for OpenAI. */
function fakeEngine(finalTranscripts = false, endpointsItself = false) {
  /** What the voice was told to say; `exact` only on a fixed line said word for word. */
  const said: Array<{ text: string; delegationId: string | null; exact?: true }> = [];
  const instructions: string[] = [];
  const starts: Array<{ apiKey: string; sdpOffer: string }> = [];
  let closed = 0;
  /** Each session's control channel, in start order; `emit` speaks on the newest. */
  const channels: Array<(event: VoiceEngineEvent, eventId?: string) => void> = [];
  const engine: VoiceEngine = {
    name: "fake-live",
    needsApiKey: true,
    // Codex's way: every finished utterance is sent, so unsent words are a request in progress.
    finalTranscripts,
    // The local engine's way: the client finds the end of each turn.
    ...(endpointsItself ? { endpointsItself } : {}),
    start: ({ apiKey, sdpOffer }) =>
      Effect.sync(() => {
        starts.push({ apiKey: apiKey ?? "", sdpOffer });
        return {
          id: `live_${starts.length}`,
          sdpAnswer: "v=0 answer",
          attach: (onEvent) =>
            Effect.sync(() => {
              channels.push((event, eventId) => onEvent(event, eventId));
            }),
          say: (text, delegationId, exact) =>
            said.push(exact === true ? { text, delegationId, exact } : { text, delegationId }),
          instruct: (text) => instructions.push(text),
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
    emit: (event: VoiceEngineEvent, eventId?: string) => channels.at(-1)?.(event, eventId),
    /** Speaks on one session's channel, the first being 0. */
    emitOn: (session: number, event: VoiceEngineEvent) => channels[session]?.(event),
  };
}

const threadEvent = (type: string, payload: Record<string, unknown>, threadId = "thread-1") =>
  ({ type, threadId, payload }) as unknown as OrchestrationV2DomainEvent;

const setup = (
  options: {
    relay?: RelayState | null;
    apiKey?: string | null;
    finalTranscripts?: boolean;
    fastAnswers?: boolean;
    summarizeLongReplies?: boolean;
    brain?: VoiceBrain | null;
    endpointsItself?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const fake = fakeEngine(options.finalTranscripts === true, options.endpointsItself === true);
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
      fastAnswers: Effect.succeed(options.fastAnswers === true),
      summarizeLongReplies: Effect.succeed(options.summarizeLongReplies === true),
      ...(options.brain === undefined ? {} : { brain: Effect.succeed(options.brain) }),
      descriptors: Effect.succeed(() => [EFFORT_DESCRIPTOR]),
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
        // William's turn ends once he has been quiet for the end-of-turn window.
        yield* TestClock.adjust(DEFAULT_END_OF_TURN_MS + 300);
        yield* settle;
      });
    return { fake, events, dispatched, records, broker, settle, speak };
  });

describe("voice call broker", () => {
  it.effect("starts a call with the server key and returns only the SDP answer", () =>
    Effect.gen(function* () {
      const { broker, fake } = yield* setup();
      const started = yield* broker.start("thread-1", "v=0 offer", "openai");
      assert.deepStrictEqual(started, { callId: "live_1", sdpAnswer: "v=0 answer" });
      assert.deepStrictEqual(fake.starts, [{ apiKey: "sk-test", sdpOffer: "v=0 offer" }]);
      // The desktop's call controls read the held-update count from the call's state.
      assert.strictEqual((yield* broker.get("live_1"))?.held, 0);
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

  it.effect("a call continuing a cut-off one says so first; a fresh call says nothing", () =>
    Effect.gen(function* () {
      const fresh = yield* setup();
      yield* fresh.broker.start("thread-1", "offer", "openai");
      assert.deepStrictEqual(fresh.fake.said, []);
      const continued = yield* setup();
      yield* continued.broker.start("thread-1", "offer", "openai", undefined, "codex");
      assert.deepStrictEqual(continued.fake.said, [
        { text: continuedLine("codex"), delegationId: null },
      ]);
      assert.include(continuedLine("codex"), "Codex voice call was cut off");
    }),
  );

  it.effect("an answered ring's opening waits for the client's audio link, then goes first", () =>
    Effect.gen(function* () {
      const { broker, fake, events, settle } = yield* setup();
      const opening = "William, this is David. The build broke. Ship it?";
      const started = yield* broker.start(
        "thread-1",
        "offer",
        "openai",
        undefined,
        undefined,
        undefined,
        opening,
        true,
      );
      // The agent asks for approval before the phone's link is up: held behind the opening.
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
      yield* settle;
      yield* TestClock.adjust("5 seconds");
      yield* settle;
      assert.deepStrictEqual(fake.said, []);
      assert.isTrue(yield* broker.ready(started.callId));
      yield* settle;
      // Said on the first tick (every 100 ms) after the settle.
      yield* TestClock.adjust(READY_SETTLE_MS + 300);
      yield* settle;
      assert.strictEqual(fake.said.length, 2);
      // The opening is a fixed line, said word for word; the approval is said as usual.
      assert.deepStrictEqual(fake.said[0], { text: opening, delegationId: null, exact: true });
      assert.match(fake.said[1]?.text ?? "", /needs approval: Delete the build folder/);
      assert.isUndefined(fake.said[1]?.exact);
      // Once the link is up, the voice speaks straight away; a second report changes nothing.
      yield* broker.ready(started.callId);
      yield* settle;
      assert.strictEqual(fake.said.length, 2);
      assert.isFalse(yield* broker.ready("no-such-call"));
    }),
  );

  it.effect("a client that never reports its link still hears the opening", () =>
    Effect.gen(function* () {
      const { broker, fake, settle } = yield* setup();
      yield* broker.start(
        "thread-1",
        "offer",
        "openai",
        undefined,
        undefined,
        undefined,
        "Hi.",
        true,
      );
      yield* TestClock.adjust(READY_FALLBACK_MS - 500);
      yield* settle;
      assert.deepStrictEqual(fake.said, []);
      yield* TestClock.adjust("1 second");
      yield* settle;
      assert.deepStrictEqual(fake.said, [{ text: "Hi.", delegationId: null, exact: true }]);
    }),
  );

  it.effect(
    "a client that doesn't report its link (an older build) hears the opening at once",
    () =>
      Effect.gen(function* () {
        const { broker, fake } = yield* setup();
        yield* broker.start("thread-1", "offer", "openai", undefined, undefined, undefined, "Hi.");
        assert.deepStrictEqual(fake.said, [{ text: "Hi.", delegationId: null, exact: true }]);
      }),
  );

  it.effect("a pause changed mid-call applies to William's next turn, with no restart", () =>
    Effect.gen(function* () {
      const { broker, fake, dispatched, settle } = yield* setup();
      yield* broker.start("thread-1", "offer", "openai", 3_000);
      assert.strictEqual((yield* broker.get("live_1"))?.endOfTurnMs, 3_000);
      const turn = (words: string, id: string, endMs: number) =>
        Effect.gen(function* () {
          fake.emit(
            { type: "input-transcript", delta: words, startMs: endMs - 500, endMs },
            `in-${id}`,
          );
          fake.emit({ type: "delegation", id, offsetMs: endMs }, `del-${id}`);
          yield* settle;
        });
      // At 3 s, a 1 s pause doesn't send.
      yield* turn("I want you to", "del_1", 2_000);
      yield* TestClock.adjust(1_000);
      yield* settle;
      assert.strictEqual(dispatched.length, 0);
      yield* TestClock.adjust(2_500);
      yield* settle;
      assert.strictEqual(dispatched.length, 1);
      // Shortened to 0.5 s during the call: the same 1 s pause now sends.
      assert.isTrue(yield* broker.setPause("live_1", 500));
      yield* settle;
      assert.strictEqual((yield* broker.get("live_1"))?.endOfTurnMs, 500);
      yield* turn("check the build", "del_2", 9_000);
      yield* TestClock.adjust(1_000);
      yield* settle;
      assert.strictEqual(dispatched.length, 2);
      assert.strictEqual((dispatched[1] as { text?: string }).text, "check the build");
      // No call, nothing to change.
      assert.isFalse(yield* broker.setPause("no-such-call", 500));
      yield* broker.hangup("live_1");
      assert.isFalse(yield* broker.setPause("live_1", 500));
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
      assert.strictEqual(dispatched.length, 0);
      yield* TestClock.adjust(DEFAULT_END_OF_TURN_MS + 300);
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
          runId: "run-1",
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

  it.effect(
    "a dropped connection keeps the call, logs why, and reconnects it with his words held",
    () => {
      const logs: Array<Logger.Options<unknown>> = [];
      return Effect.gen(function* () {
        const { broker, fake, dispatched, settle, records } = yield* setup({
          finalTranscripts: true,
        });
        yield* broker.start("thread-1", "offer", "openai");
        fake.emit({ type: "input-transcript", delta: "so are you", startMs: 0, endMs: 900 });
        fake.emit({ type: "error", message: "Connection reset without closing handshake" });
        fake.emit({ type: "closed", reason: "transport_closed" });
        yield* settle;
        yield* TestClock.adjust(DEFAULT_END_OF_TURN_MS * 4);
        yield* settle;
        const dropped = yield* broker.get("live_1");
        assert.isTrue(dropped?.live);
        assert.strictEqual(dropped?.dropped, "transport_closed");
        assert.strictEqual(dropped?.lastError, "Connection reset without closing handshake");
        assert.strictEqual(dropped?.heldWords, "so are you");
        assert.strictEqual(dispatched.length, 0, "the half sentence isn't sent");
        assert.strictEqual(fake.closed(), 1, "the dead session is closed");
        const warning = logs
          .map((entry) => Logger.formatLogFmt.log(entry))
          .find((line) => line.includes("Voice connection dropped"));
        assert.match(warning ?? "", /live_1/);
        assert.match(warning ?? "", /transport_closed/);
        assert.match(warning ?? "", /Connection reset without closing handshake/);

        // The client's new offer reconnects the same call.
        assert.strictEqual(yield* broker.reconnect("live_1", "offer-2"), "v=0 answer");
        yield* settle;
        assert.deepStrictEqual(
          fake.starts.map((start) => start.sdpOffer),
          ["offer", "offer-2"],
        );
        const back = yield* broker.get("live_1");
        assert.strictEqual(back?.dropped, null);
        assert.strictEqual(back?.lastError, null);
        // The old session's late close isn't this call's.
        fake.emitOn(0, { type: "closed", reason: "socket" });
        fake.emit({ type: "input-transcript", delta: " going to copy it", startMs: 0, endMs: 1 });
        fake.emit({ type: "delegation", id: "del_2", offsetMs: 1 });
        yield* settle;
        yield* TestClock.adjust(DEFAULT_END_OF_TURN_MS + 300);
        yield* settle;
        assert.strictEqual((yield* broker.get("live_1"))?.dropped, null);
        assert.strictEqual(
          (dispatched[0] as { text?: string }).text,
          "so are you going to copy it",
        );
        yield* broker.hangup("live_1");
        assert.strictEqual(records[0]?.endReason, "hung-up");
      }).pipe(
        Effect.provide(
          Logger.layer([Logger.make((entry) => logs.push(entry))], { mergeWithExisting: false }),
        ),
      );
    },
  );

  it.effect("a call continuing a dropped one starts with the words it held", () =>
    Effect.gen(function* () {
      const { broker, fake, dispatched, settle } = yield* setup({ finalTranscripts: true });
      yield* broker.start("thread-1", "offer", "openai");
      fake.emit({ type: "input-transcript", delta: "so are you", startMs: 0, endMs: 900 });
      fake.emit({ type: "closed", reason: "transport_closed" });
      yield* settle;
      yield* broker.hangup("live_1");
      // Not reconnectable once ended.
      const refused = yield* broker.reconnect("live_1", "offer-2").pipe(Effect.flip);
      assert.strictEqual(refused.reason, "no-call");
      yield* broker.start("thread-1", "offer-3", "openai", undefined, "codex", "live_1");
      fake.emit({ type: "input-transcript", delta: "done yet", startMs: 0, endMs: 900 });
      fake.emit({ type: "delegation", id: "del_1", offsetMs: 900 });
      yield* settle;
      yield* TestClock.adjust(DEFAULT_END_OF_TURN_MS + 300);
      yield* settle;
      assert.strictEqual((dispatched[0] as { text?: string }).text, "so are you done yet");
    }),
  );

  it.effect("holds William's turn while the client's mic hears him", () =>
    Effect.gen(function* () {
      const { broker, fake, dispatched, settle } = yield* setup();
      yield* broker.start("thread-1", "offer", "openai");
      assert.isTrue(yield* broker.micActivity("live_1", true));
      fake.emit({ type: "input-transcript", delta: "I want you to", startMs: 0, endMs: 900 });
      fake.emit({ type: "delegation", id: "del_1", offsetMs: 900 });
      yield* settle;
      for (let second = 0; second < 4; second++) {
        yield* TestClock.adjust(1_000);
        yield* broker.micActivity("live_1", true);
        yield* settle;
      }
      assert.strictEqual(dispatched.length, 0);
      yield* broker.micActivity("live_1", false);
      yield* settle;
      // "I want you to" trails off: it waits 3 s, past his 1.5 s pause.
      yield* TestClock.adjust(DEFAULT_END_OF_TURN_MS + 300);
      yield* settle;
      assert.strictEqual(dispatched.length, 0);
      yield* TestClock.adjust(DYNAMIC_UNFINISHED_MS - DEFAULT_END_OF_TURN_MS);
      yield* settle;
      assert.strictEqual(dispatched.length, 1);
      assert.isFalse(yield* broker.micActivity("no-such-call", true));
    }),
  );

  it.effect("joins a turn an engine closed itself on trailing words into the next one", () =>
    Effect.gen(function* () {
      const { broker, fake, dispatched, settle } = yield* setup({ endpointsItself: true });
      yield* broker.start("thread-1", "offer", "openai");
      fake.emit({ type: "delegation", id: "utt-1", offsetMs: 0, text: "Run the tests." });
      yield* settle;
      assert.strictEqual(dispatched.length, 1, "a finished turn goes at once");
      fake.emit({
        type: "delegation",
        id: "utt-2",
        offsetMs: 0,
        text: "Except for when it does, like when you turn the wheel and then.",
      });
      yield* settle;
      yield* TestClock.adjust(JOIN_TRAILING_MS - 500);
      yield* settle;
      assert.strictEqual(dispatched.length, 1, "trailing words are held");
      fake.emit({
        type: "delegation",
        id: "utt-3",
        offsetMs: 0,
        text: "The model changes its mind.",
      });
      yield* settle;
      assert.strictEqual(dispatched.length, 2);
      const command = dispatched[1];
      assert.strictEqual(command?.type, "message.dispatch");
      if (command?.type !== "message.dispatch") return;
      assert.match(
        JSON.stringify(command),
        /turn the wheel and then\. The model changes its mind\./,
      );
    }),
  );

  describe("fast answers", () => {
    const selection = { instanceId: "codex", model: "gpt-6.2-sol" } as never;

    it.effect("runs William's turns low while the call is live, and says no handoff", () =>
      Effect.gen(function* () {
        resetFastTurns();
        const { broker, fake, dispatched, speak } = yield* setup({ fastAnswers: true });
        yield* broker.start("thread-1", "offer", "openai");
        assert.isTrue(isFastCall("thread-1"));
        yield* speak("Are we playing tomorrow?", "del_1", 4_000);
        const command = dispatched[0];
        assert.strictEqual(command?.type, "message.dispatch");
        if (command?.type !== "message.dispatch") return;
        // No "Sent to the agent.": the answer itself is seconds away.
        assert.deepStrictEqual(fake.said, []);
        assert.deepStrictEqual(
          turnModelSelection("thread-1", command.messageId, selection).options,
          [{ id: "reasoningEffort", value: "low" }],
        );
        yield* broker.hangup("live_1");
        assert.isFalse(isFastCall("thread-1"));
        // After the call the thread's next turn names its own effort again.
        assert.deepStrictEqual(turnModelSelection("thread-1", "typed-message", selection).options, [
          { id: "reasoningEffort", value: "high" },
        ]);
      }),
    );

    it.effect("queues the agent's follow-up at full effort and speaks only the answer", () =>
      Effect.gen(function* () {
        resetFastTurns();
        const { broker, fake, events, dispatched, speak, settle } = yield* setup({
          fastAnswers: true,
        });
        yield* broker.start("thread-1", "offer", "openai");
        yield* speak("Send Coach Mike a note that we're in.", "del_1", 4_000);
        yield* Queue.offer(
          events,
          threadEvent("run.updated", {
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
            text: "I'll send Coach Mike that note.",
            streaming: false,
          }),
        );
        // Codex repeats its commitment above the follow-up: said once.
        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m1b",
            runId: "run-1",
            role: "assistant",
            text: "I'll send Coach Mike that note.\n[[continue: Email Coach Mike that William's family is in for tomorrow's game.]]",
            streaming: false,
          }),
        );
        yield* settle;
        assert.deepStrictEqual(
          fake.said.map((line) => line.text),
          ["I'll send Coach Mike that note."],
        );
        const follow = dispatched.at(-1);
        assert.strictEqual(follow?.type, "message.dispatch");
        if (follow?.type !== "message.dispatch") return;
        assert.strictEqual(follow.commandId, "personal-voice:live_1:continue-m1b");
        assert.deepStrictEqual(follow.dispatchMode, { type: "queue_after_active" });
        assert.strictEqual(follow.createdBy, "agent");
        assert.match(follow.text, /Email Coach Mike/);
        // The follow-up runs at the thread's own effort, never low.
        assert.isUndefined(turnModelSelection("thread-1", follow.messageId, selection).options);
        // Its outcome is William's: read out when it's ready, chatter dropped.
        yield* Queue.offer(
          events,
          threadEvent("run.updated", {
            id: "run-2",
            status: "running",
            userMessageId: follow.messageId,
          }),
        );
        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m2",
            runId: "run-2",
            role: "assistant",
            text: "I handed this to the mail worker. Coach Mike has the note. Elios · Area owner.",
            streaming: false,
          }),
        );
        yield* settle;
        assert.strictEqual(fake.said.at(-1)?.text, "Coach Mike has the note.");
        // A replayed message never queues it twice.
        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m1b",
            runId: "run-1",
            role: "assistant",
            text: "[[continue: again]]",
            streaming: false,
          }),
        );
        yield* settle;
        assert.strictEqual(
          dispatched.filter((command) => command.commandId.includes("continue-")).length,
          1,
        );
        yield* broker.hangup("live_1");
      }),
    );

    it.effect("off, the call is as before", () =>
      Effect.gen(function* () {
        resetFastTurns();
        const { broker, fake, events, dispatched, speak, settle } = yield* setup();
        yield* broker.start("thread-1", "offer", "openai");
        assert.isFalse(isFastCall("thread-1"));
        yield* speak("Run the tests.", "del_1", 4_000);
        assert.strictEqual(fake.said.at(-1)?.text, "Sent to the agent.");
        const command = dispatched[0];
        if (command?.type !== "message.dispatch") return assert.fail("no message");
        assert.isUndefined(turnModelSelection("thread-1", command.messageId, selection).options);
        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m1",
            runId: null,
            role: "assistant",
            text: "Done. [[continue: x]]",
            streaming: false,
          }),
        );
        yield* settle;
        assert.strictEqual(dispatched.length, 1);
        yield* broker.hangup("live_1");
      }),
    );
  });

  describe("spoken summaries and skip", () => {
    const LONG_REPLY = [
      "I checked the whole pipeline and found three issues in `apps/server/src/personal/voice/broker.ts`.",
      "```ts",
      "export function fix(input: string, options: { timeoutMs: number; fallback: boolean }) {",
      "  const spoken = spokenVersionOf(input);",
      "  if (needsSpokenSummary(spoken)) return summarize(input, options);",
      "  return spoken.text;",
      "}",
      "```",
      "The first issue was that long replies streamed verbatim through the broker and took over a minute to read aloud when an agent pasted diffs, tables, and file paths into the thread. The second issue was that tables, markdown links, and file paths were read aloud as noise instead of replaced with short phrases telling you to look at the screen. The third issue was that there was no way to skip a reply mid-stream without triggering barge-in or sending a message to the thread. Should I push the fix now?",
    ].join("\n\n");

    it.effect("summarizes long replies when enabled, and keeps verbatim path when disabled", () =>
      Effect.gen(function* () {
        let brainCalls = 0;
        const brain: VoiceBrain = {
          react: () => Effect.succeed("unused"),
          summarize: () => {
            brainCalls++;
            return Effect.succeed(
              "I found three voice pipeline issues and fixed them. Should I push the fix now? The details are on screen.",
            );
          },
          close: () => undefined,
        };
        const on = yield* setup({ summarizeLongReplies: true, brain });
        yield* on.broker.start("thread-1", "offer", "openai");
        yield* on.speak("Check the pipeline.", "del_1", 4_000);
        yield* Queue.offer(
          on.events,
          threadEvent("run.created", {
            id: "run-1",
            status: "running",
            userMessageId: "personal-voice:live_1:del_1",
          }),
        );
        yield* Queue.offer(
          on.events,
          threadEvent("message.updated", {
            id: "m-long",
            runId: "run-1",
            role: "assistant",
            text: LONG_REPLY,
            streaming: false,
          }),
        );
        yield* on.settle;
        assert.strictEqual(brainCalls, 1);
        assert.strictEqual(
          on.fake.said.at(-1)?.text,
          "I found three voice pipeline issues and fixed them. Should I push the fix now? The details are on screen.",
        );
        yield* on.broker.hangup("live_1");

        // With the setting off, Haiku is never called.
        brainCalls = 0;
        const off = yield* setup({ summarizeLongReplies: false, brain });
        yield* off.broker.start("thread-1", "offer", "openai");
        yield* off.speak("Check the pipeline.", "del_1", 4_000);
        yield* Queue.offer(
          off.events,
          threadEvent("run.created", {
            id: "run-2",
            status: "running",
            userMessageId: "personal-voice:live_1:del_1",
          }),
        );
        yield* Queue.offer(
          off.events,
          threadEvent("message.updated", {
            id: "m-long-off",
            runId: "run-2",
            role: "assistant",
            text: LONG_REPLY,
            streaming: false,
          }),
        );
        yield* off.settle;
        assert.strictEqual(brainCalls, 0);
        assert.isTrue((off.fake.said.at(-1)?.text ?? "").includes("I checked the whole pipeline"));
        yield* off.broker.hangup("live_1");
      }),
    );

    it.effect("skip drops remaining streamed chunks of that reply while the next reply plays", () =>
      Effect.gen(function* () {
        const { broker, fake, events, dispatched, speak, settle } = yield* setup({
          summarizeLongReplies: true,
        });
        yield* broker.start("thread-1", "offer", "openai");
        yield* speak("Tell me what changed.", "del_1", 4_000);
        yield* Queue.offer(
          events,
          threadEvent("run.created", {
            id: "run-1",
            status: "running",
            userMessageId: "personal-voice:live_1:del_1",
          }),
        );
        const before = dispatched.length;
        const saidBefore = fake.said.length;
        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m1",
            runId: "run-1",
            role: "assistant",
            text: "First sentence of reply one. ",
            streaming: true,
          }),
        );
        yield* settle;
        assert.strictEqual(fake.said.at(-1)?.text, "First sentence of reply one.");

        // Skip reply one: nothing sent to the thread, and further chunks of m1 are dropped.
        assert.isTrue(yield* broker.skip("live_1", 1, "m1"));
        yield* settle;
        assert.strictEqual(dispatched.length, before);

        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m1",
            runId: "run-1",
            role: "assistant",
            text: "First sentence of reply one. Second sentence of reply one.",
            streaming: false,
          }),
        );
        yield* settle;
        assert.strictEqual(fake.said.length, saidBefore + 1);

        // Reply two plays normally.
        yield* Queue.offer(
          events,
          threadEvent("message.updated", {
            id: "m2",
            runId: "run-1",
            role: "assistant",
            text: "Reply two is here.",
            streaming: false,
          }),
        );
        yield* settle;
        assert.strictEqual(fake.said.at(-1)?.text, "Reply two is here.");
        yield* broker.hangup("live_1");
      }),
    );
  });
});

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import type { VoiceEngineEvent } from "./engine.ts";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { isEcho, joinPiece, makeLocalEngine, SENT_CONFIRMATION } from "./localEngine.ts";
import {
  makeVoiceBrainBreaker,
  RATE_LIMIT_COOLDOWN,
  REACTION_GATE,
  type VoiceBrain,
} from "./voiceBrain.ts";

const encoder = new TextEncoder();

describe("local engine", () => {
  it("treats the voice's own words coming back through the mic as echo", () => {
    assert.isTrue(isEcho("the agent needs approval", ["The agent needs approval: run tests."]));
    assert.isFalse(isEcho("yes approve it", ["The agent needs approval: run tests."]));
    assert.isFalse(isEcho("stop", ["Stop"]));
  });

  it.effect("hands heard words to the call and serves what the voice says", () =>
    Effect.gen(function* () {
      const local = makeLocalEngine({
        transcribe: (pcm) => Effect.succeed(new TextDecoder().decode(pcm)),
        synthesize: (text) => Effect.succeed(encoder.encode(`mp3:${text}`)),
      });
      const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
      assert.strictEqual(local.session(session.id), session);
      const events: Array<VoiceEngineEvent> = [];
      yield* session.attach((event) => events.push(event));

      const heard = yield* local.session(session.id)!.hear(encoder.encode("run the tests"));
      assert.deepStrictEqual(heard, { text: "run the tests", echo: false, turn: true });
      assert.deepStrictEqual(events.at(-1), {
        type: "delegation",
        id: "utt-1",
        offsetMs: 0,
        text: "run the tests",
      });

      session.say("Sent to the agent.", "utt-1");
      session.say("The tests pass.", null);
      const items = local.session(session.id)!.speech(1);
      assert.deepStrictEqual(items, [{ id: 2, text: "The tests pass." }]);
      const audio = yield* local.session(session.id)!.audio(2);
      assert.strictEqual(new TextDecoder().decode(audio!), "mp3:The tests pass.");

      // The speakers playing that reply back into the mic is not a new request.
      const echo = yield* local.session(session.id)!.hear(encoder.encode("the tests pass"));
      assert.deepStrictEqual(echo, { text: "", echo: true, turn: false });

      session.close();
      assert.isUndefined(local.session(session.id));
    }),
  );

  it("joins a piece cut mid-sentence without its capital", () => {
    assert.strictEqual(
      joinPiece("I want you to", "Make the rows shorter."),
      "I want you to make the rows shorter.",
    );
    assert.strictEqual(
      joinPiece("Check the build.", "And then the rows."),
      "Check the build. And then the rows.",
    );
    assert.strictEqual(joinPiece("so", "I'm thinking"), "so I'm thinking");
    assert.strictEqual(joinPiece("", "Run it."), "Run it.");
  });

  it.effect("judges a pause by its words as heard, and sends them cleaned", () =>
    Effect.gen(function* () {
      const transcribed: Array<string> = [];
      const local = makeLocalEngine({
        transcribe: (pcm) => {
          const text = new TextDecoder().decode(pcm);
          transcribed.push(text);
          return Effect.succeed(text);
        },
        synthesize: (text) => Effect.succeed(encoder.encode(`mp3:${text}`)),
        clean: (text) => text.replace(/\bum,?\s*/gi, ""),
      });
      const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
      const events: Array<VoiceEngineEvent> = [];
      yield* session.attach((event) => events.push(event));
      const hear = local.session(session.id)!.hear;

      // A pause piece: the client judges "…the, um" as a trailing thought.
      const first = yield* hear(encoder.encode("Let's look at the, um"), true);
      assert.deepStrictEqual(first, {
        text: "Let's look at the,",
        echo: false,
        turn: false,
        soFar: "Let's look at the, um",
      });
      const second = yield* hear(encoder.encode("sidebar rows."), true);
      assert.strictEqual(second.soFar, "Let's look at the, um sidebar rows.");
      // The turn's end after a judged pause is only silence: nothing is transcribed.
      const end = yield* hear(new Uint8Array(0));
      assert.isTrue(end.turn);
      assert.deepStrictEqual(transcribed, ["Let's look at the, um", "sidebar rows."]);
      assert.deepStrictEqual(events.at(-1), {
        type: "delegation",
        id: "utt-1",
        offsetMs: 0,
        text: "Let's look at the, sidebar rows.",
      });
    }),
  );

  it.effect("joins a long turn's 30 s pieces into one turn, sent when he stops", () =>
    Effect.gen(function* () {
      const local = makeLocalEngine({
        transcribe: (pcm) => Effect.succeed(new TextDecoder().decode(pcm)),
        synthesize: (text) => Effect.succeed(encoder.encode(`mp3:${text}`)),
      });
      const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
      const events: Array<VoiceEngineEvent> = [];
      yield* session.attach((event) => events.push(event));
      const hear = local.session(session.id)!.hear;

      yield* hear(encoder.encode("I have a bench power supply, although frankly,"), true);
      const piece = yield* hear(encoder.encode("I barely use it"), true);
      assert.isFalse(piece.turn, "a piece of a long turn is not yet a turn");
      assert.isFalse(events.some((event) => event.type === "delegation"));
      // Silence ends the turn; its last piece can be empty.
      const end = yield* hear(encoder.encode(""));
      assert.isTrue(end.turn);
      assert.deepStrictEqual(
        events.filter((event) => event.type === "delegation"),
        [
          {
            type: "delegation",
            id: "utt-1",
            offsetMs: 0,
            text: "I have a bench power supply, although frankly, I barely use it",
          },
        ],
      );
      // The next turn starts fresh.
      yield* hear(encoder.encode("next thing"));
      assert.deepStrictEqual(events.at(-1), {
        type: "delegation",
        id: "utt-2",
        offsetMs: 0,
        text: "next thing",
      });
      session.close();
    }),
  );

  it.effect("renders each turn cue once, outside the transcript, and knows its echo", () =>
    Effect.gen(function* () {
      const rendered: Array<string> = [];
      const local = makeLocalEngine({
        transcribe: (pcm) => Effect.succeed(new TextDecoder().decode(pcm)),
        synthesize: (text) =>
          Effect.sync(() => {
            rendered.push(text);
            return encoder.encode(`mp3:${text}`);
          }),
      });
      const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
      const events: Array<VoiceEngineEvent> = [];
      yield* session.attach((event) => events.push(event));
      const call = local.session(session.id)!;

      const clip = yield* call.cue("received", 0);
      assert.strictEqual(new TextDecoder().decode(clip!), "mp3:Got it.");
      yield* call.cue("received", 0);
      // A second call reuses the clip too.
      const other = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
      yield* local.session(other.id)!.cue("received", 0);
      assert.deepStrictEqual(rendered, ["Got it."], "rendered once, then cached");
      assert.isNull(yield* call.cue("received", 99));
      // No transcript line, no spoken item, no message.
      assert.deepStrictEqual(events, []);
      assert.deepStrictEqual(call.speech(0), []);

      // The cue coming back through the mic is echo, not a turn.
      const echo = yield* call.hear(encoder.encode("got it"), false, ["Got it."]);
      assert.deepStrictEqual(echo, { text: "", echo: true, turn: false });
      // Only known cue phrases count: a client can't mute arbitrary words.
      const real = yield* call.hear(encoder.encode("run the build"), false, ["run the build"]);
      assert.deepStrictEqual(real, { text: "run the build", echo: false, turn: true });
      session.close();
      other.close();
    }),
  );

  it.effect(
    "says at call start when it has no voice to speak with, and logs a failure once",
    () => {
      const logs: Array<string> = [];
      const install = "Install Kokoro under Settings › Voice › Read aloud.";
      return Effect.gen(function* () {
        const local = makeLocalEngine({
          transcribe: () => Effect.succeed(""),
          synthesize: () => Effect.fail({ message: install }),
          synthesisProblem: Effect.succeed(install),
        });
        const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
        // Before William says a word, the call can warn him.
        assert.strictEqual(session.problem?.(), install);
        session.say("Sent to the agent.", null);
        session.say("The tests pass.", null);
        const first = yield* local.session(session.id)!.audio(1).pipe(Effect.flip);
        assert.strictEqual(first.message, install);
        yield* local.session(session.id)!.audio(2).pipe(Effect.flip);
        const failures = logs.filter((line) => line.includes("Local voice can't speak"));
        assert.strictEqual(failures.length, 1, "one line per call, not one per reply");
        assert.include(failures[0], session.id);
        assert.include(failures[0], "Install Kokoro");
      }).pipe(
        Effect.provide(
          Logger.layer([Logger.make((entry) => logs.push(Logger.formatLogFmt.log(entry)))], {
            mergeWithExisting: false,
          }),
        ),
      );
    },
  );

  it.effect("clears the warning once synthesis works", () =>
    Effect.gen(function* () {
      const local = makeLocalEngine({
        transcribe: () => Effect.succeed(""),
        synthesize: (text) => Effect.succeed(encoder.encode(text)),
        synthesisProblem: Effect.succeed(null),
      });
      const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
      assert.isNull(session.problem?.() ?? null);
    }),
  );

  describe("speech as it is synthesized", () => {
    /** A voice whose synthesis of each text sends two parts, 100 ms apart, then ends. */
    const streaming = () => {
      const started: Array<string> = [];
      const local = makeLocalEngine({
        transcribe: (pcm) => Effect.succeed(new TextDecoder().decode(pcm)),
        synthesize: (text, onBytes) =>
          Effect.gen(function* () {
            started.push(text);
            yield* Effect.sleep("100 millis");
            onBytes?.(encoder.encode(`${text}|`));
            yield* Effect.sleep("100 millis");
            onBytes?.(encoder.encode("end"));
            return encoder.encode(`${text}|end`);
          }),
      });
      return { local, started };
    };
    const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

    it.effect("synthesizes each sentence as soon as it is said, in order", () =>
      Effect.gen(function* () {
        const { local, started } = streaming();
        const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
        const call = local.session(session.id)!;
        session.say("First sentence.", null);
        session.say("Second sentence.", null);
        yield* TestClock.adjust("1 millis");
        // Nobody has asked for audio yet: the first is already being synthesized.
        assert.deepStrictEqual(started, ["First sentence."]);
        yield* TestClock.adjust("200 millis");
        // The second starts the moment the first is done, while the first plays.
        assert.deepStrictEqual(started, ["First sentence.", "Second sentence."]);
        assert.strictEqual(decode((yield* call.audio(1))!), "First sentence.|end");
        session.close();
      }),
    );

    it.effect("serves an item's audio part by part as it is synthesized", () =>
      Effect.gen(function* () {
        const { local } = streaming();
        const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
        const call = local.session(session.id)!;
        session.say("Hello there.", null);
        const first = yield* Effect.forkChild(call.audioPart(1, 0));
        yield* TestClock.adjust("100 millis");
        const part = (yield* Fiber.join(first))!;
        assert.deepStrictEqual(
          [decode(part.mp3), part.next, part.done],
          ["Hello there.|", 13, false],
        );
        const second = yield* Effect.forkChild(call.audioPart(1, part.next));
        yield* TestClock.adjust("100 millis");
        const last = (yield* Fiber.join(second))!;
        assert.deepStrictEqual([decode(last.mp3), last.next], ["end", 16]);
        // Once it is done, asking again answers at once, with nothing more.
        const end = (yield* call.audioPart(1, last.next))!;
        assert.deepStrictEqual([end.mp3.byteLength, end.next, end.done], [0, 16, true]);
        // Nothing new within the wait answers empty, not done, so the client asks again.
        session.say("Next.", null);
        yield* TestClock.adjust("200 millis");
        session.say("And another.", null);
        const idle = yield* Effect.forkChild(call.audioPart(3, 0));
        yield* TestClock.adjust("50 millis");
        assert.isUndefined(idle.pollUnsafe());
        session.close();
      }),
    );

    it.effect("drops what was queued once he takes a new turn", () =>
      Effect.gen(function* () {
        const { local, started } = streaming();
        const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
        yield* session.attach(() => undefined);
        const call = local.session(session.id)!;
        session.say("One.", null);
        session.say("Two.", null);
        session.say("Three.", null);
        yield* TestClock.adjust("150 millis");
        yield* call.hear(encoder.encode("wait, do something else"));
        yield* TestClock.adjust("1 second");
        // "One." was already speaking; "Two." and "Three." are never synthesized.
        assert.deepStrictEqual(started, ["One."]);
        assert.isNull(yield* call.audio(2));
        assert.isNull(yield* call.audioPart(3, 0));
        session.close();
      }),
    );
  });

  describe("voice reactions", () => {
    const withBrain = (react: VoiceBrain["react"]) => {
      const asked: Array<string> = [];
      let closed = 0;
      const brain: VoiceBrain = {
        react: (turn) => {
          asked.push(turn);
          return react(turn);
        },
        close: () => {
          closed++;
        },
      };
      const local = makeLocalEngine({
        transcribe: (pcm) => Effect.succeed(new TextDecoder().decode(pcm)),
        synthesize: (text) => Effect.succeed(encoder.encode(`mp3:${text}`)),
        brain: Effect.succeed(brain),
      });
      return { local, asked, closed: () => closed };
    };
    const start = (local: ReturnType<typeof makeLocalEngine>) =>
      Effect.gen(function* () {
        const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
        const events: Array<VoiceEngineEvent> = [];
        yield* session.attach((event) => events.push(event));
        return { session, events, local: local.session(session.id)! };
      });
    const words = "um, it cut me off again, can you get the agent to look at why?";

    /** Hears a turn on a fiber, as the client's request waits on the gate. */
    const hearing = (call: Effect.Success<ReturnType<typeof start>>, said: string) =>
      Effect.forkChild(call.local.hear(encoder.encode(said)));
    const spoken = (call: Effect.Success<ReturnType<typeof start>>) =>
      call.local.speech(0).map((item) => item.text);

    it.effect("says nothing extra when the agent's reply starts before the gate", () =>
      Effect.gen(function* () {
        const { local, asked } = withBrain(() =>
          Effect.succeed("I'll pass on the row height.").pipe(Effect.delay("500 millis")),
        );
        const call = yield* start(local);
        const fiber = yield* hearing(call, "make the sidebar rows a bit shorter");
        yield* TestClock.adjust("100 millis");
        // Haiku started beside the agent, and his words went first, verbatim.
        assert.deepStrictEqual(asked, ["make the sidebar rows a bit shorter"]);
        assert.deepStrictEqual(
          call.events.filter((event) => event.type === "delegation").map((event) => event.text),
          ["make the sidebar rows a bit shorter"],
        );
        call.session.say(SENT_CONFIRMATION, "utt-1");
        yield* TestClock.adjust("600 millis");
        // The reaction is ready but held: the gate is still open.
        assert.deepStrictEqual(spoken(call), []);
        call.session.say("Done: the rows are 28 pixels now.", "utt-1");
        const heard = yield* Fiber.join(fiber);
        assert.isUndefined(heard.reacted);
        assert.deepStrictEqual(spoken(call), [
          SENT_CONFIRMATION,
          "Done: the rows are 28 pixels now.",
        ]);
        yield* TestClock.adjust(REACTION_GATE);
        assert.strictEqual(call.local.speech(0).length, 2, "no reaction after the gate either");
      }),
    );

    it.effect("fills the wait with the reaction when the agent's reply is slow", () =>
      Effect.gen(function* () {
        const { local, closed } = withBrain(() =>
          Effect.succeed("Got it, asking the agent why you keep getting cut off.").pipe(
            Effect.delay("700 millis"),
          ),
        );
        const call = yield* start(local);
        const fiber = yield* hearing(call, words);
        yield* TestClock.adjust("100 millis");
        call.session.say(SENT_CONFIRMATION, "utt-1");
        yield* TestClock.adjust("1899 millis");
        assert.isUndefined(fiber.pollUnsafe());
        assert.deepStrictEqual(spoken(call), []);
        yield* TestClock.adjust("1 millis");
        const heard = yield* Fiber.join(fiber);
        assert.deepStrictEqual(heard, { text: words, echo: false, turn: true, reacted: true });
        // The confirmation is dropped: the reaction already said the turn landed.
        assert.deepStrictEqual(call.local.speech(0), [
          { id: 1, text: "Got it, asking the agent why you keep getting cut off." },
        ]);
        call.session.say("I found it: the turn timer was too short.", "utt-1");
        assert.deepStrictEqual(call.local.speech(1), [
          { id: 2, text: "I found it: the turn timer was too short." },
        ]);
        // The reaction coming back through the mic is echo, not a new turn.
        const echo = yield* call.local.hear(
          encoder.encode("asking the agent why you keep getting cut off"),
        );
        assert.isTrue(echo.echo);
        assert.isFalse(echo.turn);
        call.session.close();
        assert.strictEqual(closed(), 1);
      }),
    );

    it.effect("falls back to today's call when the reaction isn't ready by the gate", () =>
      Effect.gen(function* () {
        const { local } = withBrain(() => Effect.never);
        const call = yield* start(local);
        const fiber = yield* hearing(call, "check whether the tests passed");
        yield* TestClock.adjust("100 millis");
        call.session.say(SENT_CONFIRMATION, "utt-1");
        yield* TestClock.adjust(REACTION_GATE);
        const heard = yield* Fiber.join(fiber);
        assert.deepStrictEqual(heard, {
          text: "check whether the tests passed",
          echo: false,
          turn: true,
        });
        assert.deepStrictEqual(spoken(call), [SENT_CONFIRMATION]);
      }),
    );

    it.effect("skips the reaction while Haiku is still answering the turn before", () =>
      Effect.gen(function* () {
        const { local, asked } = withBrain(() => Effect.never);
        const call = yield* start(local);
        const first = yield* hearing(call, "check whether the tests passed");
        yield* TestClock.adjust(REACTION_GATE);
        yield* Fiber.join(first);
        // No gate this time: the turn is sent and answered at once, and Haiku isn't asked.
        const heard = yield* call.local.hear(encoder.encode("and look at the lint errors too"));
        assert.isTrue(heard.turn);
        assert.isUndefined(heard.reacted);
        assert.deepStrictEqual(asked, ["check whether the tests passed"]);
        assert.deepStrictEqual(
          call.events.filter((event) => event.type === "delegation").map((event) => event.text),
          ["check whether the tests passed", "and look at the lint errors too"],
        );
      }),
    );

    it.effect("falls back when the model crashes or promises an outcome", () =>
      Effect.gen(function* () {
        for (const react of [
          () => Effect.fail({ message: "Voice brain exited (1)" }),
          () => Effect.succeed("Done, that's fixed now."),
        ] satisfies Array<VoiceBrain["react"]>) {
          const { local } = withBrain(react);
          const call = yield* start(local);
          const fiber = yield* hearing(call, "look at the cut off bug");
          yield* TestClock.adjust(REACTION_GATE);
          const heard = yield* Fiber.join(fiber);
          assert.isUndefined(heard.reacted);
          assert.deepStrictEqual(call.local.speech(0), []);
          assert.deepStrictEqual(
            call.events.filter((event) => event.type === "delegation").map((event) => event.text),
            ["look at the cut off bug"],
          );
        }
      }),
    );

    it.effect("leaves stop and yes or no to the deterministic path", () =>
      Effect.gen(function* () {
        const { local, asked } = withBrain(() => Effect.succeed("Stopping."));
        const call = yield* start(local);
        const heard = yield* call.local.hear(encoder.encode("Stop."));
        assert.isTrue(heard.turn);
        assert.isUndefined(heard.reacted);
        assert.deepStrictEqual(asked, []);
      }),
    );

    it.effect(
      "never speaks Claude usage-limit text or 429 errors, cools down without stalling, and resumes after cooldown",
      () =>
        Effect.gen(function* () {
          for (const rateLimited of [
            () => Effect.succeed("You've hit your 5-hour limit · resets 8pm (America/Chicago)"),
            () => Effect.fail({ message: "API Error: 429 rate_limit_error" }),
          ] satisfies Array<VoiceBrain["react"]>) {
            const asked: Array<string> = [];
            let limited = true;
            const breaker = makeVoiceBrainBreaker({ defaultCooldown: RATE_LIMIT_COOLDOWN });
            const brain: VoiceBrain = {
              provider: "claude",
              react: (turn) => {
                asked.push(turn);
                return limited
                  ? rateLimited()
                  : Effect.succeed("Got it, asking the agent about the deploy.");
              },
              close: () => undefined,
            };
            const local = makeLocalEngine({
              transcribe: (pcm) => Effect.succeed(new TextDecoder().decode(pcm)),
              synthesize: (text) => Effect.succeed(encoder.encode(`mp3:${text}`)),
              brain: Effect.succeed(brain),
              brainBreaker: breaker,
            });
            const call = yield* start(local);

            // Turn 1 hits the limit: never spoken, gives up immediately without waiting REACTION_GATE.
            const first = yield* call.local.hear(encoder.encode("check why the build failed"));
            assert.isTrue(first.turn);
            assert.isUndefined(first.reacted);
            assert.deepStrictEqual(spoken(call), []);
            assert.deepStrictEqual(asked, ["check why the build failed"]);

            // Main thread's real reply is completely unaffected.
            call.session.say("The build failed on a missing import.", "utt-1");
            assert.deepStrictEqual(spoken(call), ["The build failed on a missing import."]);

            // Turn 2 during cooldown skips immediately without invoking Claude again.
            const second = yield* call.local.hear(
              encoder.encode("and check the lint warnings too"),
            );
            assert.isTrue(second.turn);
            assert.isUndefined(second.reacted);
            assert.deepStrictEqual(asked, ["check why the build failed"]);
            assert.deepStrictEqual(
              call.events.filter((event) => event.type === "delegation").map((event) => event.text),
              ["check why the build failed", "and check the lint warnings too"],
            );

            // After cooldown expires (advance 6h to cover parsed 8pm reset as well as 15m default), reactions work again.
            limited = false;
            yield* TestClock.adjust("6 hours");
            const thirdFiber = yield* hearing(call, "check whether the deploy succeeded");
            yield* TestClock.adjust(REACTION_GATE);
            const third = yield* Fiber.join(thirdFiber);
            assert.isTrue(third.reacted);
            assert.deepStrictEqual(asked, [
              "check why the build failed",
              "check whether the deploy succeeded",
            ]);
            assert.strictEqual(spoken(call).at(-1), "Got it, asking the agent about the deploy.");
          }
        }),
    );

    it.effect(
      "skip drops queued audio for that reply while letting the next reply synthesize",
      () =>
        Effect.gen(function* () {
          const local = makeLocalEngine({
            transcribe: () => Effect.succeed(""),
            synthesize: (text) => Effect.succeed(encoder.encode(`mp3:${text}`)),
          });
          const call = yield* start(local);
          call.local.say("Sentence one.", null, false, "msg-1");
          call.local.say("Sentence two.", null, false, "msg-1");
          call.local.skip?.(1, "msg-1");
          // Late chunk of skipped reply is dropped.
          call.local.say("Sentence three.", null, false, "msg-1");
          // Next reply synthesizes normally.
          call.local.say("Next reply.", null, false, "msg-2");
          const nextItem = call.local.speech(0).find((item) => item.replyId === "msg-2");
          assert.isDefined(nextItem);
          const skippedAudio = yield* call.local.audio(2);
          assert.isNull(skippedAudio);
          const nextAudio = yield* call.local.audio(nextItem!.id);
          assert.isNotNull(nextAudio);
        }),
    );
  });

  describe("speaker verification (voiceprint lock)", () => {
    it.effect("drops non-matching speaker turns with a notice while passing matching turns", () =>
      Effect.gen(function* () {
        let allowSpeaker = false;
        const transcribed: Array<string> = [];
        const local = makeLocalEngine({
          transcribe: (pcm) => {
            const text = new TextDecoder().decode(pcm);
            transcribed.push(text);
            return Effect.succeed(text);
          },
          synthesize: (text) => Effect.succeed(encoder.encode(`mp3:${text}`)),
          verifySpeaker: () =>
            Effect.succeed(
              allowSpeaker
                ? { outcome: "matched", score: 0.84, threshold: 0.5 }
                : { outcome: "other-speaker", score: 0.12, threshold: 0.5 },
            ),
        });
        const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
        const events: Array<VoiceEngineEvent> = [];
        yield* session.attach((event) => events.push(event));

        // Another voice walks in: dropped silently with a transcript notice, no delegation.
        const ignored = yield* local.session(session.id)!.hear(encoder.encode("dad can I play"));
        assert.deepStrictEqual(ignored, {
          text: "",
          echo: false,
          turn: false,
          ignoredSpeaker: true,
        });
        assert.deepStrictEqual(transcribed, []);
        assert.deepStrictEqual(events, [{ type: "notice", text: "Ignored another voice" }]);

        // William speaks: passes verification and delegates normally.
        allowSpeaker = true;
        const passed = yield* local.session(session.id)!.hear(encoder.encode("run the build"));
        assert.deepStrictEqual(passed, { text: "run the build", echo: false, turn: true });
        assert.deepStrictEqual(transcribed, ["run the build"]);
        assert.deepStrictEqual(events.at(-1), {
          type: "delegation",
          id: "utt-1",
          offsetMs: 0,
          text: "run the build",
        });

        session.close();
      }),
    );

    it.effect("fails open when speaker verification is unavailable", () =>
      Effect.gen(function* () {
        const local = makeLocalEngine({
          transcribe: (pcm) => Effect.succeed(new TextDecoder().decode(pcm)),
          synthesize: (text) => Effect.succeed(encoder.encode(`mp3:${text}`)),
          verifySpeaker: () => Effect.succeed({ outcome: "unavailable", reason: "model missing" }),
        });
        const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
        const events: Array<VoiceEngineEvent> = [];
        yield* session.attach((event) => events.push(event));

        const heard = yield* local.session(session.id)!.hear(encoder.encode("check status"));
        assert.deepStrictEqual(heard, { text: "check status", echo: false, turn: true });
        assert.deepStrictEqual(events.at(-1), {
          type: "delegation",
          id: "utt-1",
          offsetMs: 0,
          text: "check status",
        });

        session.close();
      }),
    );
  });
});

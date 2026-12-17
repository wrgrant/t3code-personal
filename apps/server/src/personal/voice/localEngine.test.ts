import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import type { VoiceEngineEvent } from "./engine.ts";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { isEcho, joinPiece, makeLocalEngine, SENT_CONFIRMATION } from "./localEngine.ts";
import type { VoiceBrain } from "./voiceBrain.ts";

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

    it.effect(
      "sends his words verbatim first, then speaks the reaction instead of the confirmation",
      () =>
        Effect.gen(function* () {
          const { local, asked, closed } = withBrain(() =>
            Effect.succeed("Got it, asking the agent why you keep getting cut off."),
          );
          const call = yield* start(local);
          const heard = yield* call.local.hear(encoder.encode(words));
          assert.deepStrictEqual(heard, { text: words, echo: false, turn: true, reacted: true });
          const delegations = call.events.filter((event) => event.type === "delegation");
          assert.deepStrictEqual(delegations, [
            { type: "delegation", id: "utt-1", offsetMs: 0, text: words },
          ]);
          assert.deepStrictEqual(asked, [words]);
          // The broker's confirmation for that turn would repeat what the reaction said.
          call.session.say(SENT_CONFIRMATION, "utt-1");
          assert.deepStrictEqual(call.local.speech(0), [
            { id: 1, text: "Got it, asking the agent why you keep getting cut off." },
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

    it.effect("holds the confirmation while the reaction comes, then drops it", () =>
      Effect.gen(function* () {
        const { local } = withBrain(() =>
          Effect.succeed("I'll pass on the row height.").pipe(Effect.delay("500 millis")),
        );
        const call = yield* start(local);
        const fiber = yield* Effect.forkChild(
          call.local.hear(encoder.encode("make the sidebar rows a bit shorter")),
        );
        yield* TestClock.adjust("100 millis");
        call.session.say(SENT_CONFIRMATION, "utt-1");
        assert.deepStrictEqual(call.local.speech(0), []);
        yield* TestClock.adjust("400 millis");
        assert.isTrue((yield* Fiber.join(fiber)).reacted);
        assert.deepStrictEqual(
          call.local.speech(0).map((item) => item.text),
          ["I'll pass on the row height."],
        );
      }),
    );

    it.effect("falls back to today's call when the reaction is too slow", () =>
      Effect.gen(function* () {
        const { local } = withBrain(() => Effect.never);
        const call = yield* start(local);
        const fiber = yield* Effect.forkChild(
          call.local.hear(encoder.encode("check whether the tests passed")),
        );
        yield* TestClock.adjust("100 millis");
        call.session.say(SENT_CONFIRMATION, "utt-1");
        yield* TestClock.adjust("1400 millis");
        const heard = yield* Fiber.join(fiber);
        assert.deepStrictEqual(heard, {
          text: "check whether the tests passed",
          echo: false,
          turn: true,
        });
        assert.deepStrictEqual(
          call.events.filter((event) => event.type === "delegation").map((event) => event.text),
          ["check whether the tests passed"],
        );
        assert.deepStrictEqual(
          call.local.speech(0).map((item) => item.text),
          [SENT_CONFIRMATION],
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
          const heard = yield* call.local.hear(encoder.encode("look at the cut off bug"));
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
  });
});

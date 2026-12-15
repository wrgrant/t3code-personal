import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import type { VoiceEngineEvent } from "./engine.ts";
import { isEcho, makeLocalEngine } from "./localEngine.ts";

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
      assert.strictEqual(heard, "run the tests");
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
      assert.isNull(echo);

      session.close();
      assert.isUndefined(local.session(session.id));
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
      yield* hear(encoder.encode("I barely use it"), true);
      assert.isFalse(events.some((event) => event.type === "delegation"));
      // Silence ends the turn; its last piece can be empty.
      yield* hear(encoder.encode(""));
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
});

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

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
});

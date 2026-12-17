import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { type CallVoicePick, makeCallVoice, planCallVoice } from "./callVoice.ts";
import { makeLocalEngine } from "./localEngine.ts";

const kokoro = { id: "kokoro-82m", name: "Kokoro", voices: ["af_heart", "am_michael"] };
const qwen = { id: "qwen3-tts-0.6b", name: "Qwen3-TTS 0.6B", voices: ["female-1", "male-1"] };
const decoder = new TextDecoder();
const encode = (voice: CallVoicePick, text: string) =>
  new TextEncoder().encode(`${voice.model}/${voice.voice}:${text}`);

describe("call voice", () => {
  it("speaks with the model chosen in Read aloud, with Kokoro standing by", () => {
    assert.deepStrictEqual(
      planCallVoice([kokoro, qwen], { model: "qwen3-tts-0.6b", voice: "male-1" }),
      {
        chosen: { model: "qwen3-tts-0.6b", name: "Qwen3-TTS 0.6B", voice: "male-1" },
        fallback: { model: "kokoro-82m", name: "Kokoro", voice: "af_heart" },
        notice: null,
      },
    );
    // A voice the model lacks is its first voice.
    assert.strictEqual(
      planCallVoice([kokoro, qwen], { model: "qwen3-tts-0.6b", voice: "af_heart" }).chosen?.voice,
      "female-1",
    );
  });

  it("speaks with Kokoro when nothing is chosen, keeping a chosen Kokoro voice", () => {
    assert.deepStrictEqual(planCallVoice([kokoro, qwen], { model: "", voice: "" }), {
      chosen: { model: "kokoro-82m", name: "Kokoro", voice: "af_heart" },
      fallback: null,
      notice: null,
    });
    assert.strictEqual(
      planCallVoice([kokoro], { model: "kokoro-82m", voice: "am_michael" }).chosen?.voice,
      "am_michael",
    );
  });

  it("says so when the chosen model isn't installed", () => {
    assert.deepStrictEqual(planCallVoice([kokoro], { model: "qwen3-tts-0.6b", voice: "" }), {
      chosen: { model: "kokoro-82m", name: "Kokoro", voice: "af_heart" },
      fallback: null,
      notice: "qwen3-tts-0.6b isn't installed; speaking with Kokoro.",
    });
    assert.deepStrictEqual(planCallVoice([], { model: "qwen3-tts-0.6b", voice: "" }), {
      chosen: null,
      fallback: null,
      notice: null,
    });
  });

  it.effect("moves to Kokoro for the rest of the call when the chosen model fails", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const voice = makeCallVoice({
        plan: planCallVoice([kokoro, qwen], { model: "qwen3-tts-0.6b", voice: "" }),
        synthesize: (pick, text) => {
          calls.push(pick.model);
          return pick.model === "qwen3-tts-0.6b"
            ? Effect.fail({ message: "model failed to load" })
            : Effect.succeed(encode(pick, text));
        },
      })!;
      assert.isNull(voice.notice());
      assert.strictEqual(
        decoder.decode(yield* voice.synthesize("Hello.")),
        "kokoro-82m/af_heart:Hello.",
      );
      assert.strictEqual(voice.notice(), "Qwen3-TTS 0.6B couldn't speak; speaking with Kokoro.");
      assert.strictEqual(voice.key(), "kokoro-82m:af_heart");
      yield* voice.synthesize("Again.");
      assert.deepStrictEqual(calls, ["qwen3-tts-0.6b", "kokoro-82m", "kokoro-82m"]);
    }),
  );

  it.effect("moves to Kokoro when the chosen model is too slow to start", () =>
    Effect.gen(function* () {
      const voice = makeCallVoice({
        plan: planCallVoice([kokoro, qwen], { model: "qwen3-tts-0.6b", voice: "" }),
        synthesize: (pick, text) =>
          pick.model === "qwen3-tts-0.6b" ? Effect.never : Effect.succeed(encode(pick, text)),
        startTimeout: "10 seconds",
      })!;
      const fiber = yield* Effect.forkChild(voice.synthesize("Hello."));
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual(decoder.decode(yield* Fiber.join(fiber)), "kokoro-82m/af_heart:Hello.");
      assert.strictEqual(
        voice.notice(),
        "Qwen3-TTS 0.6B was too slow to start; speaking with Kokoro.",
      );
    }),
  );

  it.effect("keeps the chosen model once it has spoken, however long a reply takes", () =>
    Effect.gen(function* () {
      let slow = false;
      const voice = makeCallVoice({
        plan: planCallVoice([kokoro, qwen], { model: "qwen3-tts-0.6b", voice: "" }),
        synthesize: (pick, text) =>
          Effect.succeed(encode(pick, text)).pipe(Effect.delay(slow ? "30 seconds" : "1 second")),
        startTimeout: "10 seconds",
      })!;
      const first = yield* Effect.forkChild(voice.synthesize("Hello."));
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(first);
      slow = true;
      const long = yield* Effect.forkChild(voice.synthesize("A long reply."));
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual(
        decoder.decode(yield* Fiber.join(long)),
        "qwen3-tts-0.6b/female-1:A long reply.",
      );
      assert.isNull(voice.notice());
    }),
  );

  it.effect("shows the fallback on the call bar and renders cues in the voice speaking", () =>
    Effect.gen(function* () {
      const voice = makeCallVoice({
        plan: planCallVoice([kokoro, qwen], { model: "qwen3-tts-0.6b", voice: "" }),
        synthesize: (pick, text) =>
          pick.model === "qwen3-tts-0.6b"
            ? Effect.fail({ message: "boom" })
            : Effect.succeed(encode(pick, text)),
      });
      const local = makeLocalEngine({
        transcribe: () => Effect.succeed(""),
        voice: Effect.succeed(voice),
      });
      const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
      assert.isNull(session.problem?.() ?? null);
      const cue = yield* local.session(session.id)!.cue("received", 0);
      assert.match(decoder.decode(cue!), /^kokoro-82m\/af_heart:/);
      assert.strictEqual(
        session.problem?.(),
        "Qwen3-TTS 0.6B couldn't speak; speaking with Kokoro.",
      );
      session.say("Done.", null);
      const audio = yield* local.session(session.id)!.audio(1);
      assert.strictEqual(decoder.decode(audio!), "kokoro-82m/af_heart:Done.");
      assert.strictEqual(
        session.problem?.(),
        "Qwen3-TTS 0.6B couldn't speak; speaking with Kokoro.",
      );
    }),
  );

  it.effect(
    "speaks at Read aloud's speed: in the model when it takes one, else played faster",
    () =>
      Effect.gen(function* () {
        const asked: Array<string> = [];
        const speedApplied = (model: string) => model === "kokoro-82m";
        const voiceFor = (model: string) =>
          makeCallVoice({
            plan: planCallVoice([kokoro, qwen], { model, voice: "" }),
            synthesize: (pick, text) => {
              asked.push(`${pick.model}:${text}`);
              return Effect.succeed(encode(pick, text));
            },
            speed: 1.5,
            speedApplied,
          })!;
        const qwenVoice = voiceFor("qwen3-tts-0.6b");
        assert.strictEqual(qwenVoice.playbackRate?.(), 1.5);
        assert.strictEqual(qwenVoice.key(), "qwen3-tts-0.6b:female-1");
        const kokoroVoice = voiceFor("kokoro-82m");
        assert.strictEqual(kokoroVoice.playbackRate?.(), 1);
        // Kokoro bakes the speed into its clips, so cached cues are kept per speed.
        assert.strictEqual(kokoroVoice.key(), "kokoro-82m:af_heart@1.5");
        // Items and every answer tell the client the rate, so reactions, replies and cues all play at it.
        const local = makeLocalEngine({
          transcribe: (pcm) => Effect.succeed(decoder.decode(pcm)),
          voice: Effect.succeed(qwenVoice),
        });
        const session = yield* local.engine.start({ apiKey: null, sdpOffer: "", instructions: "" });
        session.say("The build passes.", null);
        assert.deepStrictEqual(local.session(session.id)!.speech(0), [
          { id: 1, text: "The build passes.", rate: 1.5 },
        ]);
        const heard = yield* local.session(session.id)!.hear(new TextEncoder().encode("thanks"));
        assert.strictEqual(heard.rate, 1.5);
        session.close();
      }),
  );
});

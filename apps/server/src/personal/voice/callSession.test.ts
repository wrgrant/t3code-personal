import { assert, describe, it } from "@effect/vitest";

import {
  type CallState,
  initialCallState,
  onEngineEvent,
  onTick,
  UNFINISHED_SPEECH_MS,
} from "./callSession.ts";

const heard = (state: CallState, delta: string, now: number) =>
  onEngineEvent(state, { type: "input-transcript", delta, startMs: 0, endMs: 0 }, undefined, now)
    .state;

describe("call session: utterances without a final transcript", () => {
  it("sends words the engine never finalized once the speaker has paused", () => {
    let state = heard(initialCallState(0, undefined, true), "Stop", 1_000);
    assert.deepStrictEqual(onTick(state, 1_000 + UNFINISHED_SPEECH_MS - 1).outputs, []);
    const step = onTick(state, 1_000 + UNFINISHED_SPEECH_MS);
    assert.deepStrictEqual(
      step.outputs.map((output) => output.type),
      ["act"],
    );
    state = step.state;
    // The engine's late final transcript of the same words isn't sent again.
    const late = onEngineEvent(
      state,
      { type: "delegation", id: "utt-1", offsetMs: 0, text: "Stop." },
      undefined,
      4_000,
    );
    assert.deepStrictEqual(late.outputs, []);
  });

  it("leaves heard words to the engine when it decides what to delegate (GPT-Live)", () => {
    const state = heard(initialCallState(0), "thanks", 1_000);
    assert.deepStrictEqual(onTick(state, 10_000).outputs, []);
  });

  it("sends a finalized utterance once, without a second send from the fallback", () => {
    let state = heard(initialCallState(0, undefined, true), "run the tests", 1_000);
    const step = onEngineEvent(
      state,
      { type: "delegation", id: "utt-1", offsetMs: 0, text: "run the tests" },
      undefined,
      1_200,
    );
    assert.strictEqual(step.outputs.length, 1);
    state = step.state;
    assert.deepStrictEqual(onTick(state, 10_000).outputs, []);
  });
});

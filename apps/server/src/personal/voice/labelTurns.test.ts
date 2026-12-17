import { assert, describe, it } from "@effect/vitest";

import {
  type CallOutput,
  type CallState,
  END_TURN_TAP_MS,
  initialCallState,
  JOIN_TRAILING_MS,
  onEndTurnTap,
  onEngineEvent,
  onLabelTurns,
  onTick,
} from "./callSession.ts";

/**
 * "Label my turns": a training mode where William's turn ends only when he taps (the client posts
 * each tap to the voice turn lab). Same event sequences as the engines send (Codex: transcript
 * deltas and a delegation; local: one delegation per heard utterance).
 */

const codexCall = () => initialCallState(0, undefined, true, { endOfTurnMs: 1_500 });
// Local finds its own pauses: no server window, trailing words wait to be joined.
const localCall = () =>
  initialCallState(0, undefined, true, { endOfTurnMs: 0, joinTrailingMs: JOIN_TRAILING_MS });

const heard = (state: CallState, delta: string, now: number) =>
  onEngineEvent(state, { type: "input-transcript", delta, startMs: 0, endMs: 0 }, undefined, now)
    .state;

const finished = (state: CallState, text: string, now: number, id: string) =>
  onEngineEvent(state, { type: "delegation", id, offsetMs: 0, text }, undefined, now).state;

const acts = (outputs: ReadonlyArray<CallOutput>) =>
  outputs.flatMap((output) =>
    output.type === "act" && output.action.type === "message" ? [output.action.text] : [],
  );

function run(state: CallState, from: number, to: number) {
  const sent: Array<string> = [];
  for (let now = from; now <= to; now += 250) {
    const step = onTick(state, now);
    state = step.state;
    sent.push(...acts(step.outputs));
  }
  return { state, sent };
}

describe("label my turns", () => {
  it.each([
    ["codex", codexCall],
    ["local", localCall],
  ] as const)(
    "holds the turn through long pauses until the tap, then sends it whole (%s)",
    (_engine, call) => {
      let state = onLabelTurns(call(), true, 0).state;
      state = heard(state, "I was thinking about the shelves.", 1_000);
      state = finished(state, "I was thinking about the shelves.", 1_200, "utt-1");
      // Ten seconds of thinking: a pause that would end any turn.
      let ran = run(state, 1_250, 11_000);
      assert.deepStrictEqual(ran.sent, [], "a pause never ends a labelled turn");
      state = heard(ran.state, " Move the drill bits up a level.", 11_500);
      state = finished(state, "Move the drill bits up a level.", 11_700, "utt-2");
      ran = run(state, 11_750, 13_000);
      assert.deepStrictEqual(ran.sent, []);

      const tap = onEndTurnTap(ran.state, 13_100);
      assert.deepStrictEqual(acts(tap.outputs), [
        "I was thinking about the shelves. Move the drill bits up a level.",
      ]);
      assert.strictEqual(tap.state.endTurnAt, null, "nothing left on its way");
    },
  );

  it("takes words still on their way when he taps (Codex's late final transcript)", () => {
    let state = onLabelTurns(codexCall(), true, 0).state;
    state = heard(state, "Check the build", 1_000);
    // The final transcript hasn't come; the words are unsent when he taps.
    const tap = onEndTurnTap(state, 1_400);
    assert.deepStrictEqual(acts(tap.outputs), [], "sent once the delegation settles");
    const ran = run(tap.state, 1_500, 1_500 + END_TURN_TAP_MS);
    assert.deepStrictEqual(ran.sent, ["Check the build"]);
  });

  it("ends a normal turn early without waiting for the pause, when not labelling", () => {
    let state = codexCall();
    state = heard(state, "Ship the garage page.", 1_000);
    state = finished(state, "Ship the garage page.", 1_200, "utt-1");
    const tap = onEndTurnTap(state, 1_300);
    assert.deepStrictEqual(acts(tap.outputs), ["Ship the garage page."]);
    assert.strictEqual(tap.state.labelTurns, false);
  });

  it("a tap with nothing said sends nothing and leaves no hold behind", () => {
    const state = onLabelTurns(localCall(), true, 0).state;
    const tap = onEndTurnTap(state, 2_000);
    assert.deepStrictEqual(tap.outputs, []);
    assert.strictEqual(tap.state.endTurnAt, null);
  });

  it("turning it off lets a held turn end on the usual pause, and says so in the transcript", () => {
    let state = onLabelTurns(codexCall(), true, 0).state;
    state = heard(state, "Leave it there.", 1_000);
    state = finished(state, "Leave it there.", 1_200, "utt-1");
    state = run(state, 1_250, 5_000).state;
    state = onLabelTurns(state, false, 5_100).state;
    assert.deepStrictEqual(
      state.transcript.filter((line) => line.speaker === "call").map((line) => line.text),
      ["Labelling turns", "Stopped labelling turns"],
    );
    assert.deepStrictEqual(run(state, 5_250, 6_000).sent, ["Leave it there."]);
  });
});

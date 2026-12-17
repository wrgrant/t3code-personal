import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";

import {
  type CallOutput,
  type CallState,
  DROPPED_HANGUP_MS,
  initialCallState,
  isSpeaking,
  JOIN_TRAILING_MS,
  MIC_SPEAKING_TTL_MS,
  onEngineEvent,
  onMicActivity,
  onReconnected,
  onThreadEvent,
  onTick,
  UNFINISHED_SPEECH_MS,
} from "./callSession.ts";

/**
 * Turn-taking against the sequences Codex realtime really sends: user transcript deltas come per
 * segment and late, so a gap between them is no proof William stopped talking. The client's mic
 * says when he is speaking; these tests replay event sequences with fake times, never audio.
 */

/** Real turns from a local call that went to the thread split mid-thought. */
const SPLIT_UTT6 =
  "you know, because basically the the curvature that you've kind of started with is only getting refined over time. It's probably not like ridiculously changing, you know what I mean? Except for when it does, like when you turn the wheel and then.";
const SPLIT_UTT7 =
  "And the model decides that it's going to yeah. Change because you started to turn left, and so now instead of going straight into the into the fence, it's now going to take the left turn, like that kind of thing.";
const SPLIT_OR_ARE_WE = "Of the clothoid task calculator in real time, or are we";

const codexCall = () => initialCallState(0, undefined, true, { endOfTurnMs: 1_500 });

const heard = (state: CallState, delta: string, now: number) =>
  onEngineEvent(state, { type: "input-transcript", delta, startMs: 0, endMs: 0 }, undefined, now)
    .state;

const finished = (state: CallState, text: string, now: number, id = `utt-${now}`) =>
  onEngineEvent(state, { type: "delegation", id, offsetMs: 0, text }, undefined, now).state;

/** The client's mic: speaking, re-reported every second while he talks, then quiet. */
const mic = (state: CallState, speaking: boolean, now: number) =>
  onMicActivity(state, speaking, now).state;

const acts = (outputs: ReadonlyArray<CallOutput>) =>
  outputs.flatMap((output) =>
    output.type === "act" && output.action.type === "message" ? [output.action.text] : [],
  );

/** Ticks every 250 ms (coarser than the broker's 100 ms), collecting the messages sent. */
function run(state: CallState, from: number, to: number) {
  const sent: Array<{ at: number; text: string }> = [];
  for (let now = from; now <= to; now += 250) {
    const step = onTick(state, now);
    state = step.state;
    for (const text of acts(step.outputs)) sent.push({ at: now, text });
  }
  return { state, sent };
}

describe("call turns: the mic, not transcript timing, says when William stopped", () => {
  it("holds a finished segment while he is still talking, then sends the whole turn", () => {
    // Codex closes a segment on its own short pause and its words arrive; he keeps talking.
    let state = mic(codexCall(), true, 900);
    state = heard(state, "I want you to", 1_000);
    state = finished(state, "I want you to", 1_300);
    // The next segment's words don't arrive for 2.5 s, though the mic hears him throughout.
    for (const at of [1_900, 2_900, 3_900]) state = mic(state, true, at);
    let ran = run(state, 1_250, 4_000);
    assert.deepStrictEqual(ran.sent, [], "nothing goes while the mic hears him");
    state = mic(ran.state, false, 4_200);
    state = heard(state, " check the build", 4_400);
    state = finished(state, "check the build", 4_600);
    ran = run(state, 4_250, 7_000);
    // Silence counts from when the mic heard him stop (3 900); the words after it are just late.
    assert.deepStrictEqual(ran.sent, [{ at: 5_500, text: "I want you to check the build" }]);
  });

  it("doesn't send unfinished words as a message while the mic hears him", () => {
    // Today's 11:25 drop: words arrived, then nothing for over two seconds mid-sentence.
    let state = mic(codexCall(), true, 900);
    state = heard(state, "Yep, got it. Okay, makes sense. Um, so are you", 1_000);
    for (const at of [1_900, 2_900, 3_900]) state = mic(state, true, at);
    assert.deepStrictEqual(run(state, 1_250, 1_000 + UNFINISHED_SPEECH_MS + 2_000).sent, []);
  });

  it("falls back to transcript timing when the mic's reports stop (a lost client)", () => {
    let state = mic(codexCall(), true, 900);
    state = heard(state, "run the tests", 1_000);
    state = finished(state, "run the tests", 1_200);
    // No quiet report and no heartbeat: the speaking report lapses.
    const ran = run(state, 1_250, 900 + MIC_SPEAKING_TTL_MS + 2_000);
    assert.strictEqual(ran.sent.length, 1);
    assert.isAtLeast(ran.sent[0]?.at ?? 0, 900 + MIC_SPEAKING_TTL_MS);
  });

  it("keeps today's timing on a client with no mic signal", () => {
    let state = heard(codexCall(), "run the tests", 1_000);
    state = finished(state, "run the tests", 1_200);
    assert.deepStrictEqual(run(state, 1_250, 3_000).sent, [{ at: 2_500, text: "run the tests" }]);
  });

  it("counts silence from a quiet report, not the stale speaking one", () => {
    let state = mic(codexCall(), true, 900);
    state = mic(state, false, 1_000);
    state = heard(state, "run the tests", 1_100);
    state = finished(state, "run the tests", 1_200);
    assert.deepStrictEqual(run(state, 1_250, 3_000).sent, [{ at: 2_250, text: "run the tests" }]);
  });

  it("counts from words that land long after the mic went quiet: speech the mic missed", () => {
    let state = mic(codexCall(), true, 900);
    state = mic(state, false, 1_000);
    state = heard(state, "run the tests", 3_000);
    state = finished(state, "run the tests", 3_100);
    assert.deepStrictEqual(run(state, 3_000, 5_000).sent, [{ at: 4_500, text: "run the tests" }]);
  });
});

const thread = (type: string, payload: Record<string, unknown>) =>
  ({ type, threadId: "thread-1", payload }) as unknown as OrchestrationV2DomainEvent;

describe("call turns: a dropped voice connection", () => {
  const closed = (state: CallState, now: number) =>
    onEngineEvent(state, { type: "closed", reason: "transport_closed" }, undefined, now);

  it("keeps the call, and holds his unsent words for after the reconnect", () => {
    let state = heard(codexCall(), "Yep, got it. Um, so are you", 1_000);
    const drop = closed(state, 1_500);
    assert.isFalse(drop.state.ended);
    assert.deepStrictEqual(drop.outputs, [{ type: "dropped", reason: "transport_closed" }]);
    state = drop.state;
    // The unfinished-words fallback doesn't send them as a message.
    assert.deepStrictEqual(run(state, 1_750, 20_000).sent, []);
    state = onReconnected(state, 20_000).state;
    state = heard(state, "going to copy the extras too", 21_000);
    state = finished(state, "going to copy the extras too", 21_400);
    assert.deepStrictEqual(run(state, 21_250, 23_000).sent, [
      { at: 22_500, text: "Yep, got it. Um, so are you going to copy the extras too" },
    ]);
  });

  it("holds words waiting out the end-of-turn window too", () => {
    let state = heard(codexCall(), "check the", 1_000);
    state = finished(state, "check the", 1_200);
    state = closed(state, 1_300).state;
    assert.deepStrictEqual(run(state, 1_500, 10_000).sent, []);
    state = onReconnected(state, 10_000).state;
    state = finished(heard(state, "build", 10_500), "build", 10_600);
    assert.deepStrictEqual(
      run(state, 10_750, 13_000).sent.map((sent) => sent.text),
      ["check the build"],
    );
  });

  it("says nothing into the dead link: his reply waits for the reconnect", () => {
    let state = closed(codexCall(), 1_000).state;
    const reply = onThreadEvent(
      state,
      thread("turn-item.updated", {
        type: "approval_request",
        requestId: "req-1",
        prompt: "Run the migration",
      }),
      2_000,
    );
    state = reply.state;
    const spoken = (outputs: ReadonlyArray<CallOutput>) =>
      outputs.filter((output) => output.type === "say" || output.type === "instruct");
    assert.deepStrictEqual(spoken(reply.outputs), []);
    assert.isAbove(state.deferred.length, 0);
    const ticked = run(state, 2_250, 5_000).state;
    assert.deepStrictEqual(ticked.deferred, state.deferred, "still held while dropped");
    const back = onReconnected(ticked, 6_000);
    assert.deepStrictEqual(back.outputs, state.deferred);
    assert.deepStrictEqual(back.state.deferred, []);
  });

  it("doesn't carry GPT-Live's small talk, which it never meant to send", () => {
    let state = initialCallState(0, undefined, false, { endOfTurnMs: 1_500 });
    state = heard(state, "thanks, okay", 1_000);
    state = closed(state, 1_500).state;
    assert.strictEqual(state.carry, "");
  });

  it("ends a dropped call nobody reconnects, as cut off", () => {
    const state = closed(codexCall(), 1_000).state;
    assert.deepStrictEqual(onTick(state, 1_000 + DROPPED_HANGUP_MS - 1).outputs, []);
    const step = onTick(state, 1_000 + DROPPED_HANGUP_MS);
    assert.deepStrictEqual(step.outputs, [{ type: "hangup", reason: "engine-closed" }]);
    assert.isTrue(step.state.ended);
  });

  it("starts a continuing call with the words the cut-off one held", () => {
    const state = initialCallState(0, undefined, true, {
      endOfTurnMs: 0,
      carry: "so are you",
    });
    const step = onEngineEvent(
      state,
      { type: "delegation", id: "utt-1", offsetMs: 0, text: "going to finish the copy" },
      undefined,
      1_000,
    );
    assert.deepStrictEqual(acts(step.outputs), ["so are you going to finish the copy"]);
  });
});

describe("dynamic end of turn: the words say how long to wait", () => {
  const dynamicCall = (endOfTurnMs = 1_500) =>
    initialCallState(0, undefined, true, { endOfTurnMs, dynamicTurn: true });

  it("sends a finished sentence half a second after he stops, not the whole pause", () => {
    let state = mic(dynamicCall(), true, 900);
    state = heard(state, "Run the tests.", 1_800);
    // The mic says quiet 300 ms after his last sound: he stopped at 1 700.
    state = mic(state, false, 2_000);
    state = finished(state, "Run the tests.", 2_000);
    const ran = run(state, 2_000, 4_000);
    assert.deepStrictEqual(ran.sent, [{ at: 2_250, text: "Run the tests." }]);
  });

  it("waits the whole pause after trailing words, so the rest of the thought joins them", () => {
    let state = mic(dynamicCall(), true, 900);
    state = heard(state, "I want you to", 1_000);
    state = finished(state, "I want you to", 1_300);
    state = mic(state, false, 1_400);
    // He thinks for 1.2 s: longer than a finished sentence's wait, shorter than his pause.
    let ran = run(state, 1_500, 2_250);
    assert.deepStrictEqual(ran.sent, [], "the half sentence isn't sent");
    state = mic(ran.state, true, 2_300);
    state = heard(state, " check the build.", 2_800);
    state = mic(state, false, 3_000);
    state = finished(state, "check the build.", 3_100);
    ran = run(state, 2_500, 5_000);
    // He stopped at 2 700: half a second later, at the next tick, the whole thought goes.
    assert.deepStrictEqual(ran.sent, [{ at: 3_250, text: "I want you to check the build." }]);
  });

  it("waits a second when the words give no sign either way", () => {
    let state = mic(dynamicCall(), true, 900);
    state = heard(state, "run the tests", 1_000);
    state = finished(state, "run the tests", 1_100);
    state = mic(state, false, 1_300);
    assert.deepStrictEqual(run(state, 1_250, 3_000).sent, [{ at: 2_000, text: "run the tests" }]);
  });

  it("never makes a short answer wait longer than his pause, and off it always waits the pause", () => {
    let state = mic(dynamicCall(750), true, 900);
    state = heard(state, "run the tests", 1_000);
    state = finished(state, "run the tests", 1_100);
    state = mic(state, false, 1_300);
    assert.deepStrictEqual(run(state, 1_250, 3_000).sent, [{ at: 1_750, text: "run the tests" }]);
    let fixed = mic(codexCall(), true, 900);
    fixed = heard(fixed, "Run the tests.", 1_000);
    fixed = finished(fixed, "Run the tests.", 1_100);
    fixed = mic(fixed, false, 1_300);
    assert.deepStrictEqual(run(fixed, 1_250, 4_000).sent, [{ at: 2_500, text: "Run the tests." }]);
  });
});

describe("long turns on a Codex call: thinking out loud isn't cut at a breath", () => {
  const dynamicCall = () =>
    initialCallState(0, undefined, true, { endOfTurnMs: 1_500, dynamicTurn: true });

  it("waits 3 s after trailing words, so the rest of the sentence joins", () => {
    // A real turn that went out as two messages, cut after "and then." at a 1.5 s pause.
    let state = mic(dynamicCall(), true, 900);
    state = heard(state, SPLIT_UTT6, 1_000);
    state = finished(state, SPLIT_UTT6, 1_100);
    state = mic(state, false, 1_300);
    let ran = run(state, 1_250, 3_750);
    assert.deepStrictEqual(ran.sent, [], "not cut at 1.5 s, nor at 2.5 s");
    state = mic(ran.state, true, 3_800);
    state = heard(state, " the model decides to change.", 4_500);
    state = mic(state, false, 4_800);
    state = finished(state, "the model decides to change.", 4_800);
    ran = run(state, 4_000, 9_000);
    assert.strictEqual(ran.sent.length, 1);
    assert.match(ran.sent[0]!.text, /turn the wheel and then\. the model decides to change\.$/);
  });

  it("waits 2 s after a long turn's sentence end, not half a second", () => {
    let state = mic(dynamicCall(), true, 900);
    state = heard(state, SPLIT_UTT7, 1_000);
    state = finished(state, SPLIT_UTT7, 1_100);
    state = mic(state, false, 1_300);
    // He stopped at 1 000: sent at the first tick 2 s later, not at 1 500.
    assert.deepStrictEqual(run(state, 1_250, 4_000).sent, [{ at: 3_000, text: SPLIT_UTT7 }]);
  });
});

describe("local calls: the server joins a turn the client closed on trailing words", () => {
  // The local engine ends turns itself, so the call has no end-of-turn wait of its own.
  const localCall = () =>
    initialCallState(0, undefined, false, { endOfTurnMs: 0, joinTrailingMs: JOIN_TRAILING_MS });

  it("sends a finished turn at once", () => {
    const step = onEngineEvent(
      heard(localCall(), " Run the tests.", 1_000),
      { type: "delegation", id: "utt-1", offsetMs: 0, text: "Run the tests." },
      undefined,
      1_000,
    );
    assert.deepStrictEqual(acts(step.outputs), ["Run the tests."]);
    assert.deepStrictEqual(
      acts(
        onEngineEvent(
          localCall(),
          { type: "delegation", id: "utt-2", offsetMs: 0, text: SPLIT_UTT7 },
          undefined,
          1_000,
        ).outputs,
      ),
      [SPLIT_UTT7],
    );
  });

  it("holds a turn that ends on trailing words, and joins the next turn into one message", () => {
    // The client closed utt-6 at its pause; William went on 2.5 s later.
    let state = heard(localCall(), ` ${SPLIT_UTT6}`, 1_000);
    state = finished(state, SPLIT_UTT6, 2_500, "utt-6");
    let ran = run(state, 2_500, 5_250);
    assert.deepStrictEqual(ran.sent, [], "held for the rest of the thought");
    assert.isTrue(isSpeaking(ran.state, 5_250), "nothing is said over the held turn");
    // A piece of his next words arrives: the hold counts from them.
    state = heard(ran.state, " And the model decides", 5_000);
    ran = run(state, 5_250, 7_750);
    assert.deepStrictEqual(ran.sent, []);
    state = heard(ran.state, " to change.", 7_800);
    // The rest of the thought ends finished: both go as one message, at once.
    const step = onEngineEvent(
      state,
      { type: "delegation", id: "utt-7", offsetMs: 0, text: "And the model decides to change." },
      undefined,
      7_900,
    );
    assert.deepStrictEqual(acts(step.outputs), [`${SPLIT_UTT6} And the model decides to change.`]);
  });

  it("sends the held words when nothing follows within the hold", () => {
    let state = heard(
      localCall(),
      " Of the clothoid task calculator in real time, or are we",
      1_000,
    );
    state = finished(state, SPLIT_OR_ARE_WE, 2_500);
    const ran = run(state, 2_500, 6_000);
    assert.deepStrictEqual(ran.sent, [{ at: 5_500, text: SPLIT_OR_ARE_WE }]);
  });
});

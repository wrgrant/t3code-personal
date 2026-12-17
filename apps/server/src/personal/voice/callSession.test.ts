import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";

import {
  type CallOutput,
  type CallState,
  HANGUP_WARNING_MS,
  IDLE_HANGUP_MS,
  initialCallState,
  MAX_CALL_MS,
  onEngineEvent,
  onThreadEvent,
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

const codexCall = (options: { maxCallMs?: number | null } = {}) =>
  initialCallState(0, undefined, true, { endOfTurnMs: 1_500, ...options });

const finished = (state: CallState, text: string, now: number, id = `utt-${now}`) =>
  onEngineEvent(state, { type: "delegation", id, offsetMs: 0, text }, undefined, now);

const thread = (type: string, payload: Record<string, unknown>) =>
  ({ type, threadId: "thread-1", payload }) as unknown as OrchestrationV2DomainEvent;

const said = (outputs: ReadonlyArray<CallOutput>) =>
  outputs.flatMap((output) => (output.type === "say" ? [output.text] : []));

describe("call session: end of turn", () => {
  it("doesn't end William's turn on a short mid-sentence pause", () => {
    let state = heard(codexCall(), "I want you to", 1_000);
    // The engine calls the turn done on a half-second pause.
    let step = finished(state, "I want you to", 1_500);
    assert.deepStrictEqual(step.outputs, []);
    state = step.state;
    assert.deepStrictEqual(onTick(state, 1_000 + 1_499).outputs, []);
    // He carries on after a one-second pause; the words join the same turn.
    state = heard(state, " fix the build", 2_400);
    state = finished(state, "fix the build", 2_900).state;
    assert.deepStrictEqual(onTick(state, 2_400 + 1_499).outputs, []);
    step = onTick(state, 2_400 + 1_500);
    assert.deepStrictEqual(step.outputs, [
      {
        type: "act",
        action: { type: "message", text: "I want you to fix the build" },
        delegationId: "utt-2900",
      },
    ]);
  });

  it("sends at once when the engine already waited (local)", () => {
    const state = initialCallState(0, undefined, true, { endOfTurnMs: 0 });
    assert.strictEqual(finished(state, "run the tests", 1_000).outputs.length, 1);
  });
});

describe("call session: other agents' updates", () => {
  /** William asks, his run starts, and his words are in flight. */
  const askedAndRunning = () => {
    let state = finished(heard(codexCall(), "run the tests", 1_000), "run the tests", 1_200).state;
    const sent = onTick(state, 2_600);
    assert.strictEqual(sent.outputs[0]?.type, "act");
    state = sent.state;
    return onThreadEvent(
      state,
      thread("run.created", {
        id: "run-own",
        status: "running",
        userMessageId: "personal-voice:codex-1:utt-1200",
      }),
      2_700,
    ).state;
  };

  it("holds a worker update while William's turn is in flight, says his reply first, then offers it", () => {
    let state = askedAndRunning();
    // A worker's update arrives mid-exchange: nothing is said.
    let step = onThreadEvent(
      state,
      thread("message.updated", {
        id: "m-worker",
        runId: "run-worker",
        role: "assistant",
        text: "The phone build finished.",
        streaming: false,
      }),
      3_000,
    );
    assert.deepStrictEqual(step.outputs, []);
    state = step.state;
    assert.deepStrictEqual(said(onTick(state, 3_250).outputs), []);
    // His reply is spoken as soon as it lands.
    step = onThreadEvent(
      state,
      thread("message.updated", {
        id: "m-own",
        runId: "run-own",
        role: "assistant",
        text: "All 40 tests pass.",
        streaming: false,
      }),
      4_000,
    );
    assert.deepStrictEqual(said(step.outputs), ["All 40 tests pass."]);
    state = step.state;
    // Still his exchange until his run finishes.
    assert.deepStrictEqual(said(onTick(state, 4_250).outputs), []);
    state = onThreadEvent(
      state,
      thread("run.updated", { id: "run-own", status: "completed" }),
      5_000,
    ).state;
    step = onTick(state, 5_250);
    assert.deepStrictEqual(said(step.outputs), ["One update came in. Want it?"]);
    state = step.state;
    // "Yes" reads it, and nothing goes to the thread.
    state = finished(heard(state, "Yes please", 6_000), "Yes please", 6_200).state;
    step = onTick(state, 7_500);
    assert.deepStrictEqual(
      step.outputs.map((output) => output.type),
      ["say"],
    );
    assert.deepStrictEqual(said(step.outputs), ["The phone build finished."]);
  });

  it("never speaks over William: his reply waits until he stops talking", () => {
    let state = askedAndRunning();
    state = heard(state, "and also the linter", 3_000);
    let step = onThreadEvent(
      state,
      thread("message.updated", {
        id: "m-own",
        runId: "run-own",
        role: "assistant",
        text: "Running them now.",
        streaming: false,
      }),
      3_100,
    );
    assert.deepStrictEqual(step.outputs, []);
    state = finished(step.state, "and also the linter", 3_300).state;
    // His new words go first, then the held reply.
    step = onTick(state, 4_500);
    assert.strictEqual(step.outputs[0]?.type, "act");
    assert.deepStrictEqual(said(onTick(step.state, 4_750).outputs), ["Running them now."]);
  });
});

describe("call session: hanging up", () => {
  it("has no time limit on an unbilled engine, and warns before an idle hangup", () => {
    let state = codexCall({ maxCallMs: null });
    state = onThreadEvent(state, thread("run.updated", { id: "r", status: "running" }), 0).state;
    assert.isFalse(onTick(state, MAX_CALL_MS + 1).state.ended);
    state = onThreadEvent(state, thread("run.updated", { id: "r", status: "completed" }), 0).state;
    const warned = onTick(state, IDLE_HANGUP_MS - HANGUP_WARNING_MS);
    assert.match(said(warned.outputs)[0] ?? "", /hang up in thirty seconds/);
    // The voice saying the warning isn't activity.
    state = onEngineEvent(
      warned.state,
      { type: "output-transcript", delta: "It's gone quiet." },
      undefined,
      IDLE_HANGUP_MS - HANGUP_WARNING_MS + 1_000,
    ).state;
    assert.deepStrictEqual(onTick(state, IDLE_HANGUP_MS).outputs, [
      { type: "hangup", reason: "idle" },
    ]);
  });

  it("warns before a billed call's ceiling", () => {
    const state = initialCallState(0, undefined, false, { maxCallMs: MAX_CALL_MS });
    assert.match(
      said(onTick(state, MAX_CALL_MS - HANGUP_WARNING_MS).outputs)[0] ?? "",
      /time limit/,
    );
  });
});

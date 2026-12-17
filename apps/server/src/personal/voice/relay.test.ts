import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";

import {
  initialRelayState,
  interpretUtterance,
  relayEvent,
  spokenSummary,
  type RelayState,
} from "./relay.ts";

// Events carry only the fields the relay reads; the rest of each payload doesn't matter here.
const event = (type: string, payload: Record<string, unknown>) =>
  ({ type, threadId: "thread-1", payload }) as unknown as OrchestrationV2DomainEvent;

const run = (id: string, status: string) => event("run.updated", { id, status });
const reply = (id: string, text: string, streaming = false) =>
  event("message.updated", { id, role: "assistant", text, streaming });
const approval = (requestId: string, prompt: string) =>
  event("turn-item.updated", {
    type: "approval_request",
    requestId,
    requestKind: "command",
    prompt,
  });
const question = (requestId: string, allowCustomAnswer = false) =>
  event("turn-item.updated", {
    type: "user_input_request",
    requestId,
    questions: [
      {
        id: "q1",
        header: "Pick",
        question: "Which branch?",
        options: [
          { label: "Main", description: "the default" },
          { label: "Release", description: "the release line", value: "release" },
        ],
        allowCustomAnswer,
      },
    ],
  });

const fold = (events: ReadonlyArray<OrchestrationV2DomainEvent>, state = initialRelayState) => {
  const spoken: string[] = [];
  for (const next of events) {
    const step = relayEvent(state, next);
    state = step.state;
    if (step.speak !== null) spoken.push(step.speak);
  }
  return { state, spoken };
};

describe("voice relay: thread events to speech", () => {
  it("says a shell command is a shell command instead of reading it out", () => {
    const { spoken } = fold([
      run("run-1", "running"),
      approval("req-1", "touch ~/voiceproof.txt && ls -l ~/voiceproof.txt"),
    ]);
    assert.deepStrictEqual(spoken, ["The agent needs approval: a shell command. Approve or deny?"]);
  });

  it("doesn't ask again about a request already answered when its item updates", () => {
    const { spoken } = fold([
      run("run-1", "running"),
      approval("req-1", "touch a file"),
      event("runtime-request.updated", { id: "req-1", status: "resolved" }),
      approval("req-1", "touch a file"),
    ]);
    assert.deepStrictEqual(spoken, ["The agent needs approval: touch a file. Approve or deny?"]);
  });

  it("speaks the agent's final reply once, as prose without code or paths", () => {
    const { spoken } = fold([
      run("run-1", "running"),
      reply("m1", "Partial", true),
      reply(
        "m1",
        "Fixed the bug in `parse()`.\n\n```ts\nconst x = 1;\n```\n\nSee /Users/someone/app/src/a.ts for details.",
      ),
      reply("m1", "Fixed the bug in `parse()`."),
      run("run-1", "completed"),
    ]);
    assert.deepStrictEqual(spoken, ["Fixed the bug in parse(). See a file for details."]);
  });

  it("says a streaming reply a sentence at a time, each once, as the agent writes it", () => {
    const { spoken } = fold([
      run("run-1", "running"),
      reply("m1", "I found it", true),
      reply("m1", "I found it: the timer was too short. I raised", true),
      reply("m1", "I found it: the timer was too short. I raised it to ninety seconds.", true),
      reply(
        "m1",
        "I found it: the timer was too short. I raised it to ninety seconds.\n\n```ts\nconst a",
        true,
      ),
      reply(
        "m1",
        "I found it: the timer was too short. I raised it to ninety seconds.\n\n```ts\nconst a = 1;\n```\n\nThe build passes.",
      ),
      run("run-1", "completed"),
    ]);
    assert.deepStrictEqual(spoken, [
      "I found it: the timer was too short.",
      "I raised it to ninety seconds.",
      "The build passes.",
    ]);
  });

  it("never says a voice marker that is still being written", () => {
    const fast = { ...initialRelayState, fast: true };
    const { spoken } = fold(
      [
        reply("m1", "Checking the build now. [[contin", true),
        reply("m1", "Checking the build now. [[continue: run the full suite.]]", true),
        reply("m1", "Checking the build now. [[continue: run the full suite.]]"),
      ],
      fast,
    );
    assert.deepStrictEqual(spoken, ["Checking the build now."]);
  });

  it("trims a long reply to its first sentences", () => {
    const long = Array.from({ length: 60 }, (_, i) => `Sentence number ${i} is here.`).join(" ");
    const summary = spokenSummary(long, 120);
    assert.isAtMost(summary.length, 120);
    assert.isTrue(summary.endsWith("."));
  });

  it("tracks the working run and says when it fails or stops", () => {
    const started = fold([run("run-1", "running")]);
    assert.strictEqual(started.state.activeRunId, "run-1");
    assert.deepStrictEqual(fold([run("run-1", "failed")], started.state).spoken, [
      "The run failed.",
    ]);
    assert.deepStrictEqual(fold([run("run-1", "interrupted")], started.state).spoken, ["Stopped."]);
    // Another thread's run ending says nothing.
    assert.deepStrictEqual(fold([run("run-9", "failed")], started.state).spoken, []);
  });

  it("reads an approval out once and forgets it when it resolves", () => {
    const asked = fold([
      run("run-1", "running"),
      approval("req-1", "Run `rm -rf build`"),
      approval("req-1", "x"),
    ]);
    assert.strictEqual(asked.spoken.length, 1);
    assert.match(asked.spoken[0] ?? "", /needs approval: Run rm -rf build\. Approve or deny\?/);
    assert.strictEqual(asked.state.pending?.requestId, "req-1");
    const resolved = fold(
      [event("runtime-request.updated", { id: "req-1", status: "resolved" })],
      asked.state,
    );
    assert.isNull(resolved.state.pending);
  });

  it("reads a question with numbered options", () => {
    const { spoken } = fold([question("req-2")]);
    assert.deepStrictEqual(spoken, [
      "The agent asks: Which branch? Options are 1: Main, 2: Release.",
    ]);
  });
});

describe("voice relay: speech to thread actions", () => {
  const working: RelayState = { ...initialRelayState, activeRunId: "run-1" };

  it("sends ordinary speech to the thread as a message", () => {
    assert.deepStrictEqual(interpretUtterance(initialRelayState, " Add a test for the parser. "), {
      type: "message",
      text: "Add a test for the parser.",
    });
  });

  it("keeps small talk on the call instead of sending it to the thread", () => {
    for (const words of ["Thanks!", "okay", "Thank you so much.", "hmm", "Hi there"])
      assert.deepStrictEqual(interpretUtterance(initialRelayState, words), { type: "ignore" });
    assert.strictEqual(
      interpretUtterance(initialRelayState, "Thanks, now run the tests").type,
      "message",
    );
  });

  it("interrupts a working agent on stop, and sends stop as a message when idle", () => {
    assert.deepStrictEqual(interpretUtterance(working, "Stop."), {
      type: "interrupt",
      runId: "run-1",
    });
    assert.deepStrictEqual(interpretUtterance(working, "cancel that please"), {
      type: "interrupt",
      runId: "run-1",
    });
    assert.strictEqual(interpretUtterance(initialRelayState, "stop").type, "message");
    // A sentence that merely starts with "stop" is a request, not an interrupt.
    assert.strictEqual(
      interpretUtterance(working, "stop using tabs in the config").type,
      "message",
    );
  });

  it("answers a pending approval only on a clear yes or no", () => {
    const pending = fold([
      run("run-1", "running"),
      approval("req-1", "Delete the build folder"),
    ]).state;
    assert.deepStrictEqual(interpretUtterance(pending, "Yes, go ahead."), {
      type: "respond",
      requestId: "req-1",
      decision: "accept",
      spoken: "Approved.",
    });
    assert.strictEqual(interpretUtterance(pending, "No.").type, "respond");
    assert.strictEqual(
      (interpretUtterance(pending, "nope") as { decision?: string }).decision,
      "decline",
    );
    const unclear = interpretUtterance(pending, "what does it do?");
    assert.strictEqual(unclear.type, "clarify");
    assert.strictEqual(interpretUtterance(pending, "stop").type, "interrupt");
  });

  it("answers a question by number, by label, or in free text when allowed", () => {
    const pending = fold([question("req-2")]).state;
    assert.deepStrictEqual(interpretUtterance(pending, "Option two"), {
      type: "respond",
      requestId: "req-2",
      answers: { q1: "release" },
      spoken: "Answered Release.",
    });
    assert.deepStrictEqual((interpretUtterance(pending, "main") as { answers?: unknown }).answers, {
      q1: "Main",
    });
    assert.strictEqual(interpretUtterance(pending, "whatever you think").type, "clarify");
    const open = fold([question("req-3", true)]).state;
    assert.deepStrictEqual(
      (interpretUtterance(open, "the hotfix branch") as { answers?: unknown }).answers,
      { q1: "the hotfix branch" },
    );
  });
});
